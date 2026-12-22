/**
 * Programmatic entry point.
 *
 * Use this when calling agentic-pi in-process from a Node host (e.g.
 * lastlight). It returns a fully-resolved `RunResult` carrying the same
 * information lastlight's `opencode-executor` needs from the JSONL stream
 * (sessionId, finalText, tokens, cost, sandbox + GitHub status, etc.)
 * plus the raw event records so the caller can do anything else they want
 * with them.
 *
 * Never writes to `process.stdout` or `process.stderr`. Hand it an
 * `onEvent` and/or `onWarn` callback if you want to observe live.
 */

import type { AgentContext } from "./agent-context.js";
import type { RunConfig } from "./args.js";
import { type ProviderEndpointOverrides, validateProviderOverrides } from "./providers.js";
import { type CommandPolicy, validateCommandPolicy } from "./command-policy.js";
import type { GitHubAuthEnv } from "./extensions/github/auth.js";
import type { McpServerStatus } from "./extensions/mcp/index.js";
import { type PiRunConfig, validatePiRunConfig } from "./pi-config.js";

/**
 * Pi thinking level. Matches Pi's `thinkingLevel` enum. Kept as a local
 * string-union rather than imported from `@earendil-works/pi-agent-core`
 * (which is a transitive dep we don't import directly — see AGENTS.md
 * hard rule #3).
 */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
import { CollectorSink, TeeSink, type EmitterRecord, type EmitterSink } from "./emitter.js";
import { runOnce, type RunOnceExitCode } from "./runner.js";

export interface RunOptions {
  // ── Required ────────────────────────────────────────────────────
  /** "provider/model_id", e.g. "anthropic/claude-haiku-5-5". */
  model: string;
  /** The prompt to send to the agent. */
  prompt: string;

  // ── Optional, mirror the CLI flags ──────────────────────────────
  /** Pi thinking level. */
  thinking?: ThinkingLevel;
  /** GitHub profile: "read" | "issues-write" | "review-write" | "repo-write". */
  profile?: string;
  /**
   * Path to the credential store (`auth.json`) Pi's `AuthStorage` reads for
   * model authentication — API keys AND OAuth tokens (Anthropic Pro/Max,
   * ChatGPT/Codex, GitHub Copilot). Expired OAuth tokens are refreshed and
   * re-persisted here. Default: `<agent-dir>/auth.json` (`~/.pi/agent`, or
   * `$PI_CODING_AGENT_DIR`).
   *
   * The model call runs in THIS process — the sandbox executes only tools — so
   * pointing this at a host store is all a subscription-login provider (Codex,
   * Claude Pro, Copilot) needs; no token has to cross into the sandbox VM.
   */
  authFile?: string;
  /**
   * Override the GitHub REST API base URL for the built-in `github_*` tools
   * (Octokit's `baseUrl`). Test/eval escape hatch: point the real GitHub tools
   * at a fake GitHub server so a workflow runs unchanged with its `github_*`
   * calls mocked. Falls back to the `GITHUB_API_URL` env var. Production leaves
   * this unset (→ `https://api.github.com`).
   */
  githubApiBaseUrl?: string;
  /**
   * GitHub credentials for the `github_*` tools, **replacing** `process.env` for
   * this run (`{ GITHUB_TOKEN }`, or the `GITHUB_APP_ID` /
   * `GITHUB_APP_PRIVATE_KEY_PATH` / `GITHUB_APP_INSTALLATION_ID` triple).
   *
   * Pass this whenever more than one `run()` can be in flight in the same
   * process: `process.env` is global, so per-run credentials handed over that
   * channel leak between runs (lastlight #215 — a run used another run's
   * repo-scoped token and every write 403'd). Unset = read `process.env`, which
   * is correct for a single run per process.
   */
  githubAuthEnv?: GitHubAuthEnv;
  /** Sandbox backend. Default: "none". */
  sandbox?: "none" | "gondolin";
  /**
   * Image to boot when `sandbox: "gondolin"`. Values:
   *   - `"default"` (recommended) — bundled `agentic-pi-dev` image
   *     (auto-downloaded into `~/.cache/agentic-pi/images/`).
   *   - `"gondolin-builtin"` — stock `alpine-base:latest`, no toolchain.
   *   - absolute path — local `gondolin build` output directory.
   * Default: `"default"`.
   */
  sandboxImage?: string;
  /** Working directory. Default: process.cwd(). */
  cwd?: string;
  /** Skip session persistence. Default: false. */
  noSession?: boolean;
  /** Override session storage directory. */
  sessionDir?: string;
  /** Disable Pi's built-in tools (read/write/edit/bash/grep/find/ls). */
  noBuiltinTools?: boolean;
  /** Explicit tool allowlist. */
  tools?: string[];
  /**
   * Environment variables to inject into the sandbox VM (ignored when
   * `sandbox: "none"`). When `sandbox: "gondolin"` with a `profile`
   * configured, a short-lived GitHub installation token is auto-injected
   * as `GITHUB_TOKEN` + `GH_TOKEN` — values here override the auto ones.
   */
  sandboxEnv?: Record<string, string>;
  /**
   * HTTP egress allowlist for the sandbox VM. Without this, gondolin's
   * HTTP interceptor returns 502 to every outbound request.
   *
   *   - `undefined` (default): allow the standard GitHub hosts + common
   *      public package registries (npm, pypi, crates, go, rubygems,
   *      alpine/debian apt). See `DEFAULT_GUEST_ALLOWED_HOSTS` in
   *      `sandbox/gondolin.ts` for the exact list.
   *   - explicit `string[]`: caller-supplied allowlist (replaces default).
   *   - `null`: disable HTTP hooks entirely; gondolin blocks egress.
   *
   * Ignored when `sandbox: "none"`.
   */
  allowedHttpHosts?: string[] | null;

  /**
   * Web-search extension toggle. Default: `true` (auto-enables when a
   * provider API key env var is present). Set to `false` to suppress the
   * `web_search` / `web_fetch` tools entirely.
   */
  webSearch?: boolean;
  /**
   * Force a specific web-search provider: `"tavily" | "brave" | "exa"`.
   * Overrides env-var-based auto-detection. The matching API key env var
   * (`TAVILY_API_KEY`, `BRAVE_SEARCH_API_KEY`, `EXA_API_KEY`) must still
   * be present; otherwise the extension skips with a warning.
   */
  webSearchProvider?: "tavily" | "brave" | "exa";
  /**
   * Per-run cap on combined `web_search` + `web_fetch` calls. Default: 30.
   * Once exceeded, further calls return a structured rate-limit error
   * payload (the agent can recover).
   */
  webSearchMaxCalls?: number;

  /**
   * File-search extension (FFF) toggle. Default: `true` — bundled and
   * enabled for every run. Set to `false` to fall back to Pi's built-in
   * `find`/`grep`.
   */
  fileSearch?: boolean;
  /**
   * FFF mode. Default: `"override"` (FFF replaces built-in `find`/`grep`
   * under the same names). The `PI_FFF_MODE` env var, if set, wins.
   */
  fileSearchMode?: "override" | "tools-only" | "tools-and-ui";

  /**
   * Extra Agent Skill paths to load, beyond Pi's default discovery
   * (`~/.pi/agent/skills`, `~/.agents/skills`, `.pi/skills`, `.agents/skills`,
   * package `skills/`). Each entry is a directory of skills OR a single skill
   * dir/file. Additive even with `noSkills`. Maps e.g. `~/.claude/skills` into
   * the agent.
   */
  skillPaths?: string[];
  /**
   * Disable Pi's default skill discovery. Explicit `skillPaths` still load.
   * Default: discovery enabled (Pi's default).
   */
  noSkills?: boolean;
  /**
   * Load the cwd's project config (`.pi/settings.json`, `.pi/extensions`,
   * `.pi/mcp.json`, `.pi/SYSTEM.md`, project skills). Default: off — the cwd
   * is usually a checkout of someone else's branch, and that config is code
   * and prompt.
   */
  trustProject?: boolean;
  /**
   * Run with a new, empty agent dir instead of `~/.pi/agent` /
   * `$PI_CODING_AGENT_DIR`, removed when the run ends. For callers that run
   * many agents in one process or container, where an earlier run (or the
   * host's own pi config) must not leak in.
   */
  freshAgentDir?: boolean;

  /**
   * Max auto-retry attempts for transient model errors (429 rate limit, 503
   * overloaded, 5xx, network/timeout). Exponential backoff. `0` disables.
   * Overrides `retry.maxRetries` from Pi settings.json; defaults to
   * agentic-pi's per-minute-window default when unset.
   */
  maxRetries?: number;
  /**
   * Base backoff delay in ms: `delay = base * 2^(attempt-1)`. Overrides
   * `retry.baseDelayMs` from Pi settings.json; defaults to agentic-pi's when
   * unset.
   */
  retryBaseDelayMs?: number;

  /**
   * Hard cap on the number of agent steps, where a "step" is one Pi turn —
   * one model call plus the tool executions it triggers. When the agent
   * completes `maxSteps` turns and still intends to continue (the last turn
   * ran tools), the run is stopped: a `max_steps_reached` record is emitted,
   * `result.maxStepsReached` is set, and the agent terminates with a normal
   * `agent_end`. Unset (default) means no cap — Pi loops until the agent
   * answers with no tool calls. Must be `>= 1`.
   */
  maxSteps?: number;

  /**
   * Timeout (seconds) for gate commands — installs, builds, full test suites.
   * When set, the bash tool gets one guideline to pass this timeout and judge
   * gates by exit code, and a smaller model-supplied timeout on a recognised
   * gate command is raised to it. Unset (default) = no guidance, no change.
   * CLI equivalent: `--gate-timeout <seconds>`.
   */
  gateTimeoutSeconds?: number;

  /**
   * Allow, log or block classes of bash command (`install`, `install-scratch`,
   * `test`, `host`) — lastlight#403, #404. `log` and `block` emit a `command_policy` event;
   * `block` refuses the call with a model-facing reason. Validated here, so an
   * unknown class or mode throws. Unset (default) = every command runs.
   * CLI equivalent: `--command-policy <json>` / `AGENTIC_PI_COMMAND_POLICY`.
   */
  commandPolicy?: CommandPolicy;

  // ── OpenTelemetry ───────────────────────────────────────────────
  /**
   * Enable OTEL traces + metrics export. Default: `false` (or env
   * `AGENTIC_PI_OTEL_ENABLED=1`). `false` here force-disables. Requires an
   * OTLP endpoint via `OTEL_EXPORTER_OTLP_ENDPOINT` or `otelEndpoint`.
   * Standard `OTEL_*` env vars are honored by the SDK. Sandbox/env-driven
   * callers can leave this unset and rely on `AGENTIC_PI_OTEL_ENABLED`.
   */
  otel?: boolean;
  /** Attach bounded raw content to spans. Default: `false` (metadata-only). */
  otelIncludeContent?: boolean;
  /** Override OTEL service name (default: "agentic-pi"). */
  otelServiceName?: string;
  /** Override the OTLP endpoint base URL (escape hatch; prefer the env var). */
  otelEndpoint?: string;

  // ── Provider endpoints ──────────────────────────────────────────
  /**
   * Point providers at a different endpoint — a self-hosted or corporate LLM
   * gateway rather than the vendor (lastlight#373).
   * `{ anthropic: { baseUrl: "https://gateway.internal/anthropic" } }` is enough
   * for a provider pi knows; an unknown one also needs `api` and `apiKeyEnv`.
   * Unset (the default) leaves every provider on its built-in endpoint.
   *
   * In-process equivalent of the CLI's `--providers` /
   * `AGENTIC_PI_PROVIDERS` — which is the route to a run that executes inside a
   * container, where the caller only controls the environment.
   */
  providers?: ProviderEndpointOverrides;

  // ── pi configuration ────────────────────────────────────────────
  /**
   * pi settings, codemode, tool_search, MCP servers and extension files (see
   * {@link PiRunConfig}). Validated here, so a malformed config throws. MCP
   * servers reach a run ONLY through this — no `mcp.json` is ever read. An
   * `extension_status` record for `codemode` / `mcp` is emitted when they are
   * configured, mirrored in `result.codemode` / `result.mcp`.
   * CLI equivalent: `--pi-config <json>` / `AGENTIC_PI_PI_CONFIG`, `--extension`.
   */
  piConfig?: PiRunConfig;
  /**
   * The map `${VAR}` in `piConfig.mcpServers[*].env` / `.headers` resolves
   * from, **replacing** `process.env` — pass it (even `{}`) whenever more than
   * one `run()` can be in flight in one process, for the same reason as
   * `githubAuthEnv` (lastlight #215). Unset = `process.env`. A variable that is
   * unset fails that server, not the run.
   */
  piEnv?: Record<string, string>;
  /**
   * The host's agent context (persona + rules), injected into the system
   * prompt where pi's context-file walk would have found a file at `path`
   * (default `<parent of cwd>/AGENTS.md`); a file the walk finds in that
   * directory is replaced. The checkout's own `AGENTS.md` / `CLAUDE.md` still
   * load. Unset or empty ⇒ nothing is injected. CLI equivalent: the
   * `--stdin-secrets` frame's `agentContext`.
   */
  agentContext?: AgentContext;

  // ── Observability hooks ─────────────────────────────────────────
  /**
   * Called for every emitted JSONL record in order. Same shape that the
   * CLI writes to stdout, with `sessionId` and `timestamp` already injected.
   * Use this to mirror events into your own jsonl file, push deltas to a
   * UI, or persist sessionId early.
   */
  onEvent?: (record: EmitterRecord) => void;

  /**
   * Called for human-readable warnings (e.g. partial GitHub creds). The
   * CLI writes these to stderr; in-process callers usually want to log
   * them somewhere structured.
   */
  onWarn?: (message: string) => void;

  /**
   * Extra sink to fan records out to (in addition to the internal
   * collector that powers `result.records`). Useful if you want to write
   * the shim jsonl directly without buffering through onEvent.
   */
  extraSink?: EmitterSink;

  /**
   * Abort the run: the agent session is aborted and `run()` resolves with the
   * records so far (a terminal `agent_end` is still emitted). Aborted before
   * the prompt is sent ⇒ a `fatal_error` and exit code 1, no model call.
   */
  signal?: AbortSignal;
}

/** Outcome of one agentic-pi run. */
export interface RunResult {
  /** Exit code the CLI would have returned (0 = ok, 1 = runtime error, 2 = config error). */
  exitCode: RunOnceExitCode;
  /** True iff `exitCode === 0`. */
  ok: boolean;
  /** True iff a terminal `agent_end` (not `willRetry`) was seen (clean termination). */
  agentEnded: boolean;
  /**
   * True iff the terminal `agent_end` was synthesized by the runner because Pi
   * resolved the prompt without emitting one (e.g. a retry aborted mid-backoff).
   * `agentEnded` is still true in this case — the run terminated cleanly — but
   * the final text may be empty.
   */
  agentEndSynthesized?: boolean;
  /** True iff at least one tool returned an error. */
  toolErrors: boolean;
  /**
   * True iff the run's LAST tool result errored (isError). Unlike the sticky
   * `toolErrors`, this reflects only the final tool call, so an empty
   * completion that follows a recovered tool failure is not misread as a tool
   * error. Undefined when no tool ran.
   */
  lastToolErrored?: boolean;
  /**
   * True iff the run was stopped because it hit the `maxSteps` cap — i.e. the
   * agent completed `maxSteps` turns and still wanted to continue. False when
   * the agent finished on its own (or no cap was set). Mirrors the
   * `max_steps_reached` record.
   */
  maxStepsReached: boolean;
  /** If a fatal error short-circuited the run, this is set. */
  fatalError?: { name: string; message: string };

  /** Pi session id (from the session header line). May be undefined if preflight failed. */
  sessionId?: string;
  /** cwd the agent ran in. */
  cwd?: string;
  /** ISO timestamp of session start. */
  startedAt?: string;

  /** Concatenated final assistant text (the agent's "answer"). */
  finalText: string;
  /** Full message array from `agent_end` (user + assistant + toolResult messages). */
  messages: unknown[];

  /** Stats from the synthesized `usage_snapshot` event. */
  stats?: {
    userMessages: number;
    assistantMessages: number;
    toolCalls: number;
    toolResults: number;
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    cost: number;
  };

  /** Mirrors of the `sandbox_status` and `extension_status` lines. */
  sandbox?: { backend: string; status: Record<string, unknown> };
  github?: {
    status: "configured" | "skipped";
    reason?: string;
    message?: string;
    profile?: string;
    toolCount: number;
  };
  webSearch?: {
    status: "configured" | "skipped";
    reason?: string;
    message?: string;
    provider?: string;
    toolCount: number;
    maxCalls?: number;
  };
  fileSearch?: {
    status: "configured" | "skipped";
    reason?: string;
    message?: string;
    mode?: string;
    toolCount: number;
  };
  /**
   * Mirror of the `skills_status` line. Present only when skills were
   * configured (`skillPaths`/`noSkills`) or at least one skill was discovered;
   * absent on a default run with no skills (matching the gated event).
   */
  skills?: {
    status: "default" | "configured" | "disabled";
    discovered: number;
    skills: Array<{ name: string; source: string; modelInvocable: boolean }>;
    mappedPaths: string[];
    noSkills: boolean;
  };
  /**
   * Mirror of the telemetry `extension_status` line. Present only when OTEL
   * was requested (enabled or explicitly disabled); absent on a default run.
   */
  telemetry?: {
    status: "configured" | "skipped";
    reason?: string;
    message?: string;
    includeContent?: boolean;
  };
  /**
   * Mirror of the codemode `extension_status` line. Present only when the pi
   * config names codemode / toolSearch, or MCP servers loaded them.
   */
  codemode?: {
    status: "configured" | "skipped";
    reason?: "disabled";
    /** "default": active from the first prompt; "mcp": activated when a codemode-exposure server connects. */
    activation?: "default" | "mcp";
    mode?: "on" | "only";
    inlineBudget?: number;
    models?: boolean;
    toolSearch: "configured" | "skipped";
  };
  /**
   * Mirror of the mcp `extension_status` line: each enabled server's state when
   * the prompt was sent. Present only when the pi config has MCP servers.
   */
  mcp?: {
    status: "configured" | "skipped";
    reason?: "no-usable-servers";
    servers: McpServerStatus[];
  };

  /** Every JSONL record the run emitted, in order. */
  records: EmitterRecord[];
  /** Warnings that would have gone to stderr in CLI mode. */
  warnings: string[];
}

/**
 * Run agentic-pi in-process and return a fully-derived result.
 *
 * @example
 * ```ts
 * import { run } from "agentic-pi";
 *
 * const result = await run({
 *   model: "anthropic/claude-haiku-5-5",
 *   prompt: "list the open PRs on owner/repo",
 *   profile: "read",
 *   noSession: true,
 * });
 *
 * console.log(result.finalText);
 * console.log(result.stats?.cost, "USD");
 * ```
 */
export async function run(options: RunOptions): Promise<RunResult> {
  const config: RunConfig = {
    model: options.model,
    thinking: options.thinking,
    profile: options.profile,
    authFile: options.authFile,
    githubApiBaseUrl: options.githubApiBaseUrl,
    githubAuthEnv: options.githubAuthEnv,
    cwd: options.cwd ?? process.cwd(),
    noSession: options.noSession ?? false,
    sessionDir: options.sessionDir,
    noBuiltinTools: options.noBuiltinTools ?? false,
    tools: options.tools,
    dangerouslySkipPermissions: false,
    sandbox: options.sandbox ?? "none",
    sandboxEnv: options.sandboxEnv,
    sandboxImage: options.sandboxImage,
    allowedHttpHosts: options.allowedHttpHosts,
    webSearch: options.webSearch ?? true,
    webSearchProvider: options.webSearchProvider,
    webSearchMaxCalls: options.webSearchMaxCalls,
    fileSearch: options.fileSearch ?? true,
    fileSearchMode: options.fileSearchMode,
    skillPaths: options.skillPaths,
    noSkills: options.noSkills,
    trustProject: options.trustProject,
    freshAgentDir: options.freshAgentDir,
    maxRetries: options.maxRetries,
    retryBaseDelayMs: options.retryBaseDelayMs,
    maxSteps: options.maxSteps,
    gateTimeoutSeconds: options.gateTimeoutSeconds,
    commandPolicy: options.commandPolicy
      ? validateCommandPolicy(options.commandPolicy, "commandPolicy")
      : undefined,
    otel: options.otel,
    otelIncludeContent: options.otelIncludeContent,
    otelServiceName: options.otelServiceName,
    otelEndpoint: options.otelEndpoint,
    providers: options.providers
      ? validateProviderOverrides(options.providers, "providers")
      : undefined,
    piConfig: options.piConfig ? validatePiRunConfig(options.piConfig, "piConfig") : undefined,
    piEnv: options.piEnv,
    agentContext: options.agentContext,
  };

  const collector = new CollectorSink(options.onEvent);
  const sink: EmitterSink = options.extraSink
    ? new TeeSink([collector, options.extraSink])
    : collector;

  const warnings: string[] = [];
  const onWarn = (msg: string) => {
    warnings.push(msg);
    options.onWarn?.(msg);
  };

  const exitCode = await runOnce(config, options.prompt, { sink, onWarn, signal: options.signal });

  return buildResult(exitCode, collector.records, warnings);
}

/**
 * Fold the emitted JSONL records into a `RunResult`. Exported for unit tests:
 * the terminal-event handling (willRetry filtering, synthesized agent_end,
 * finalText backfill) is pure record→result logic and testable without a live
 * session.
 */
export function buildResult(
  exitCode: RunOnceExitCode,
  records: EmitterRecord[],
  warnings: string[],
): RunResult {
  const result: RunResult = {
    exitCode,
    ok: exitCode === 0,
    agentEnded: false,
    toolErrors: false,
    maxStepsReached: false,
    finalText: "",
    messages: [],
    records,
    warnings,
  };

  for (const r of records) {
    switch (r.type) {
      case "session":
        result.sessionId = r.id as string;
        result.cwd = r.cwd as string;
        result.startedAt = r.timestamp as string;
        break;

      case "sandbox_status":
        result.sandbox = {
          backend: r.backend as string,
          status: (r.status as Record<string, unknown>) ?? {},
        };
        break;

      case "extension_status":
        if (r.extension === "github") {
          result.github = {
            status: r.status as "configured" | "skipped",
            reason: r.reason as string | undefined,
            message: r.message as string | undefined,
            profile: r.profile as string | undefined,
            toolCount: (r.toolCount as number) ?? 0,
          };
        } else if (r.extension === "web-search") {
          result.webSearch = {
            status: r.status as "configured" | "skipped",
            reason: r.reason as string | undefined,
            message: r.message as string | undefined,
            provider: r.provider as string | undefined,
            toolCount: (r.toolCount as number) ?? 0,
            maxCalls: r.maxCalls as number | undefined,
          };
        } else if (r.extension === "file-search") {
          result.fileSearch = {
            status: r.status as "configured" | "skipped",
            reason: r.reason as string | undefined,
            message: r.message as string | undefined,
            mode: r.mode as string | undefined,
            toolCount: (r.toolCount as number) ?? 0,
          };
        } else if (r.extension === "telemetry") {
          result.telemetry = {
            status: r.status as "configured" | "skipped",
            reason: r.reason as string | undefined,
            message: r.message as string | undefined,
            includeContent: r.includeContent as boolean | undefined,
          };
        } else if (r.extension === "codemode") {
          const c = r as unknown as NonNullable<RunResult["codemode"]>;
          result.codemode = {
            status: c.status,
            reason: c.reason,
            activation: c.activation,
            mode: c.mode,
            inlineBudget: c.inlineBudget,
            models: c.models,
            toolSearch: c.toolSearch,
          };
        } else if (r.extension === "mcp") {
          result.mcp = {
            status: r.status as "configured" | "skipped",
            reason: r.reason as "no-usable-servers" | undefined,
            servers: (r.servers as McpServerStatus[]) ?? [],
          };
        }
        break;

      case "skills_status":
        result.skills = {
          status: r.status as "default" | "configured" | "disabled",
          discovered: (r.discovered as number) ?? 0,
          skills: (r.skills as NonNullable<RunResult["skills"]>["skills"]) ?? [],
          mappedPaths: (r.mappedPaths as string[]) ?? [],
          noSkills: (r.noSkills as boolean) ?? false,
        };
        break;

      case "message_end": {
        // Accumulate assistant text. Pi's message structure:
        // r.message = { role: "assistant", content: [{type:"text", text:"…"}, ...] }
        const m = r.message as
          | { role?: string; content?: Array<{ type?: string; text?: string }> }
          | undefined;
        if (m?.role === "assistant" && Array.isArray(m.content)) {
          // Keep only the LATEST assistant text (final answer overwrites
          // intermediate ones). Pi guarantees the last assistant message
          // before agent_end is the final answer.
          const text = m.content
            .filter((c) => c.type === "text" && typeof c.text === "string")
            .map((c) => c.text as string)
            .join("");
          if (text) result.finalText = text;
        }
        break;
      }

      case "tool_execution_end":
        // A call made from a codemode script (parentToolCallId) is the
        // script's business — it may catch the failure. Its own result counts.
        if (r.parentToolCallId) break;
        result.lastToolErrored = r.isError === true;
        if (r.isError === true) result.toolErrors = true;
        break;

      case "max_steps_reached":
        result.maxStepsReached = true;
        break;

      case "agent_end": {
        // Intermediate agent_end events (before an auto-retry) carry
        // willRetry: true — they are not the run finishing.
        if (r.willRetry) break;
        result.agentEnded = true;
        if (r.synthesized === true) result.agentEndSynthesized = true;
        const msgs = Array.isArray(r.messages) ? (r.messages as unknown[]) : [];
        result.messages = msgs;
        // Backfill the final answer if no assistant message_end carried text
        // (e.g. the synthesized-terminal case). Walk the last assistant
        // message the same way the message_end branch does.
        if (!result.finalText) {
          for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i] as
              | { role?: string; content?: Array<{ type?: string; text?: string }> }
              | undefined;
            if (m?.role === "assistant" && Array.isArray(m.content)) {
              const text = m.content
                .filter((c) => c.type === "text" && typeof c.text === "string")
                .map((c) => c.text as string)
                .join("");
              if (text) {
                result.finalText = text;
                break;
              }
            }
          }
        }
        break;
      }

      case "usage_snapshot":
        result.stats = r.stats as RunResult["stats"];
        break;

      case "fatal_error":
        result.fatalError = r.error as { name: string; message: string };
        break;
    }
  }

  return result;
}
