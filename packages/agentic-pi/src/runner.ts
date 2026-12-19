/**
 * One-shot Pi SDK runner.
 *
 * Creates an AgentSession, subscribes to events, sends one prompt, waits for
 * `agent_end`, emits a synthetic usage snapshot, and exits.
 *
 * The runner is sink-agnostic: events flow through an `Emitter` whose sink
 * is provided by the caller. The CLI passes a `StdoutSink`; the
 * programmatic `run()` API passes a `CollectorSink`. Warnings flow through
 * an `onWarn` callback for the same reason — so library consumers never
 * see `process.stderr` writes they didn't ask for.
 */

import {
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  createBashToolDefinition,
  createCodemodeExtension,
  createToolSearchExtension,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentSessionEvent,
  ExtensionFactory,
  ExtensionUIContext,
  RetrySettings,
} from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { withAgentContext } from "./agent-context.js";
import type { RunConfig } from "./args.js";
import { Emitter, type EmitterRecord, type EmitterSink } from "./emitter.js";
import { surfaceTerminalError, tailAssistantError } from "./terminal-error.js";

/** The element type of an `agent_end` event's `messages` (Pi's `AgentMessage`). */
type AgentMsg = Extract<AgentSessionEvent, { type: "agent_end" }>["messages"][number];
import { loadGitHubExtension, isMisconfigurationSkip } from "./extensions/github/index.js";
import {
  loadWebSearchExtension,
  isMisconfigurationSkip as isWebSearchMisconfig,
} from "./extensions/web-search/index.js";
import {
  loadFileSearchExtension,
  isMisconfigurationSkip as isFileSearchMisconfig,
} from "./extensions/file-search/index.js";
import { loadSkillsExtension, buildSkillsStatusEvent } from "./extensions/skills/index.js";
import { parseModelSpec, registerProviderOverrides, resolveModel } from "./models.js";
import { resolveRetrySettings } from "./retry.js";
import { cacheWarmingVeto } from "./cache-warming.js";
import { applyGateTimeout } from "./gate-timeout.js";
import { commandPolicyGate } from "./command-policy-gate.js";
import { GUEST_WORKSPACE } from "./sandbox/gondolin.js";
import { buildSandbox, type ImageDescriptor, type SandboxResult } from "./sandbox/index.js";
import { ensureImage, ImageLoaderError } from "./sandbox/images/loader.js";
import { createTelemetry, resolveTelemetryConfig } from "./telemetry/index.js";
import { mcpSecretNames, prepareMcp } from "./extensions/mcp/index.js";

/**
 * How long a run waits for its MCP servers before the prompt, so the status
 * record says how each one ended up. pi would let the first codemode call wait
 * instead, but then the record could only ever say "connecting".
 */
const MCP_CONNECT_WAIT_MS = 30_000;

/** How long the run waits for extensions (MCP servers closing) on session_shutdown. */
const SHUTDOWN_WAIT_MS = 4_000;

export interface RunOnceDeps {
  /** Sink for all JSONL records. Required. */
  sink: EmitterSink;
  /** Called with human-readable warning text. Default: no-op. */
  onWarn?: (message: string) => void;
  /**
   * Stops the run when it aborts: the session is aborted, so the loop ends
   * with a normal terminal `agent_end` and the run returns. Already aborted
   * when the prompt would start ⇒ the prompt is never sent.
   */
  signal?: AbortSignal;
  /**
   * `process.env` belongs to this run alone — the CLI, one process per turn.
   * Once the MCP servers' `${VAR}`s are resolved, every MCP secret name is
   * deleted from it, so nothing the model can run (its shell, a codemode
   * worker, the gondolin guest) inherits one. Never set by `run()`: other runs
   * in the process share `process.env`, and their secrets come in `piEnv`.
   */
  ownsProcessEnv?: boolean;
}

export type RunOnceExitCode = 0 | 1 | 2;

export async function runOnce(
  config: RunConfig,
  prompt: string,
  deps: RunOnceDeps,
): Promise<RunOnceExitCode> {
  // A fresh agent dir holds nothing a previous process could have planted
  // there (settings.json, extensions/, models.json, SYSTEM.md): a caller that
  // runs many agents over untrusted checkouts, as a reused container does,
  // asks for one per run. Otherwise pi's own (~/.pi/agent or
  // $PI_CODING_AGENT_DIR) — the user's config is the point of a CLI run.
  if (!config.freshAgentDir) return runOnceIn(config, prompt, deps, getAgentDir());
  const agentDir = mkdtempSync(join(tmpdir(), "agentic-pi-agent-"));
  try {
    return await runOnceIn(config, prompt, deps, agentDir);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
}

async function runOnceIn(
  config: RunConfig,
  prompt: string,
  deps: RunOnceDeps,
  agentDir: string,
): Promise<RunOnceExitCode> {
  const warn = deps.onWarn ?? (() => undefined);

  // Resolved up front so the telemetry extension_status can be emitted in the
  // same block as the others. Off unless explicitly enabled (see resolver).
  const telemetryConfig = resolveTelemetryConfig(config, process.env);

  // Model auth (API keys + OAuth tokens) is read from the credential store.
  // `config.authFile` lets a caller point at a specific auth.json (e.g. a host
  // store shared across runs); undefined falls back to `<agent-dir>/auth.json`.
  // The model call happens in this process, so the store never enters the VM.
  //
  // pi 0.80.7+ dropped the `AuthStorage` export and the
  // `ModelRegistry.create(store)` + `authStorage`/`modelRegistry` session
  // options in favour of a single `ModelRuntime` (built from the auth path)
  // threaded into the session. ModelRegistry is now a sync facade over that
  // runtime; `refresh()` loads models.json so resolveModel's custom-model
  // fallback can see registered providers.
  const modelRuntime = await ModelRuntime.create({
    authPath: config.authFile ?? join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });
  const modelRegistry = new ModelRegistry(modelRuntime);
  // Endpoint overrides go on BEFORE the refresh so models.json composes over an
  // already-moved provider rather than the vendor default (lastlight#373).
  const providerOverrides = config.providers ?? {};
  registerProviderOverrides(modelRegistry, providerOverrides, config.model, warn);
  // Test-only scripted provider (`scripted/<key>`, see src/testing/): imported
  // lazily so a production run never loads the testing module.
  const runModel = parseModelSpec(config.model);
  if (runModel.provider === "scripted") {
    const { createScriptedProvider } = await import("./testing/scripted-provider.js");
    modelRegistry.registerProvider(createScriptedProvider(runModel.modelId));
  }
  await modelRegistry.refresh();
  const model = resolveModel(config.model, modelRegistry, providerOverrides);

  const sessionManager = buildSessionManager(config);

  // GitHub extension built FIRST so the runner can mint an installation
  // token before the sandbox boots — the token is one of the env values
  // we hand to the VM. Building the extension is cheap (no LLM, no IO
  // except reading the PEM); failures surface as a warning, not an exit.
  // `githubAuthEnv`, when the caller sets it, is the ONLY credential source —
  // process.env is not consulted. That's what lets a host run several agents
  // concurrently in one process without their tokens crossing (lastlight #215).
  const github = loadGitHubExtension(config.profile, {
    baseUrl: config.githubApiBaseUrl ?? process.env.GITHUB_API_URL,
    env: config.githubAuthEnv,
    cwd: config.cwd,
  });

  // Loud about misconfigurations (partial App creds, unreadable PEM) — the
  // user almost certainly meant for GitHub to work. Silent about benign
  // skips (no --profile, no creds at all).
  if (isMisconfigurationSkip(github)) {
    warn(`GitHub extension disabled (${github.reason}): ${github.message ?? ""}`);
  } else if (github.status === "skipped" && github.reason === "no-credentials" && config.profile) {
    warn(
      `--profile=${config.profile} set but no GITHUB_APP_* or GITHUB_TOKEN env vars found; GitHub tools disabled`,
    );
  }

  // Web-search extension. Host-process execution (does not consume the
  // Gondolin egress allowlist or expose API keys to the VM). Silent skip
  // when no API key is set; warning when the user explicitly picked a
  // provider whose key is missing.
  const webSearch = loadWebSearchExtension({
    webSearch: config.webSearch,
    webSearchProvider: config.webSearchProvider,
    webSearchMaxCalls: config.webSearchMaxCalls,
  });
  if (isWebSearchMisconfig(webSearch)) {
    warn(`web-search extension disabled (${webSearch.reason}): ${webSearch.message ?? ""}`);
  } else if (webSearch.status === "configured" && webSearch.message) {
    // e.g. "multiple provider keys present; using tavily — set
    // WEB_SEARCH_PROVIDER to override". Soft warning, not a misconfig.
    warn(`web-search: ${webSearch.message}`);
  }

  // File-search extension (FFF). Bundled, default-on. Unlike github /
  // web-search it doesn't contribute customTools — it's a full Pi
  // extension loaded through the resource loader below. Here we only
  // resolve the package and decide the mode; load failures are
  // non-fatal (the agent falls back to Pi's built-in find/grep).
  const fileSearch = loadFileSearchExtension({
    fileSearch: config.fileSearch,
    fileSearchMode: config.fileSearchMode,
  });
  // pi-fff reads its mode from the PI_FFF_MODE env in SDK mode (there is
  // no CLI flag source). Publish the resolved mode, but never clobber an
  // explicit operator-set value.
  if (fileSearch.status === "configured" && fileSearch.mode && !process.env.PI_FFF_MODE) {
    process.env.PI_FFF_MODE = fileSearch.mode;
  }
  if (isFileSearchMisconfig(fileSearch)) {
    warn(`file-search extension disabled (${fileSearch.reason}): ${fileSearch.message ?? ""}`);
  }

  // Agent Skills (https://agentskills.io). Pi discovers skills from default
  // locations on its own; this only normalizes operator-mapped --skill paths
  // (tilde/relative → absolute, drop missing) for the resource loader below.
  const skills = loadSkillsExtension({
    skillPaths: config.skillPaths,
    noSkills: config.noSkills,
    cwd: config.cwd,
  });
  for (const w of skills.warnings) warn(`skills: ${w}`);

  // Compose the env for the sandbox VM. Order (later wins):
  //   1. Auto-injected GITHUB_TOKEN/GH_TOKEN from a minted installation
  //      token (when sandbox=gondolin AND github extension is configured).
  //   2. User-provided --sandbox-env entries.
  // App PEM is never copied into the VM — only the short-lived token.
  const sandboxEnv: Record<string, string> = {};
  if (config.sandbox === "gondolin" && github.status === "configured" && github.auth) {
    try {
      const token = await github.auth.getToken();
      sandboxEnv.GITHUB_TOKEN = token;
      sandboxEnv.GH_TOKEN = token;
    } catch (err) {
      warn(`Could not mint a GitHub installation token for sandbox env: ${(err as Error).message}`);
    }
  }
  // MCP secrets are for the MCP transports in this process, never the model's
  // shell: kept out of the guest even when a caller lists them here.
  const mcpSecrets = mcpSecretNames(config.piConfig?.mcpServers, config.piEnv, process.env, config.sandboxEnv);
  if (config.sandboxEnv) {
    for (const [k, v] of Object.entries(config.sandboxEnv)) if (!mcpSecrets.has(k)) sandboxEnv[k] = v;
  }

  // Resolve --sandbox-image to an absolute path + descriptor. Default
  // when --sandbox=gondolin is "default" (auto-downloaded
  // agentic-pi-dev image). Explicit "gondolin-builtin" opts out.
  let imagePath: string | undefined;
  let imageDescriptor: ImageDescriptor | undefined;
  if (config.sandbox === "gondolin") {
    const selector = config.sandboxImage ?? "default";
    try {
      const resolved = await ensureImage(selector);
      if (resolved.kind === "builtin") {
        imageDescriptor = { name: "gondolin-builtin", source: "builtin" };
      } else {
        imagePath = resolved.imagePath;
        imageDescriptor = resolved.descriptor;
      }
    } catch (err) {
      if (err instanceof ImageLoaderError) {
        // When the user didn't explicitly ask for the default image
        // (i.e. they didn't pass --sandbox-image), fall back to the
        // gondolin builtin with a warning so they still get a working
        // sandbox. If they passed --sandbox-image=default explicitly,
        // a failure there is fatal — they asked for this image.
        if (config.sandboxImage === undefined) {
          warn(
            `default image unavailable (${err.message}); falling back to gondolin-builtin. Hint: ${err.hint}`,
          );
          imageDescriptor = { name: "gondolin-builtin", source: "builtin" };
        } else {
          warn(`--sandbox-image=${selector} failed: ${err.message}. Hint: ${err.hint}`);
          return 2;
        }
      } else {
        throw err;
      }
    }
  }

  // Build the sandbox backend (boots Gondolin VM if --sandbox gondolin).
  // Done eagerly so VM-boot / preflight failures surface before any tokens
  // are spent on a prompt.
  const sandboxOutcome = await buildSandbox({
    backend: config.sandbox,
    cwd: config.cwd,
    env: Object.keys(sandboxEnv).length > 0 ? sandboxEnv : undefined,
    imagePath,
    image: imageDescriptor,
    allowedHttpHosts: config.allowedHttpHosts,
  });
  if (!sandboxOutcome.ok) {
    warn(
      `--sandbox=${sandboxOutcome.backend} failed (${sandboxOutcome.reason}): ${sandboxOutcome.hint}`,
    );
    return 2;
  }
  const sandbox: SandboxResult = sandboxOutcome.sandbox;

  // When a sandbox is active it supplies its own read/write/edit/bash that
  // route through the VM; Pi's host built-ins of the same names must be
  // suppressed so they don't shadow ours.
  const noToolsMode = config.noBuiltinTools
    ? "builtin"
    : sandbox.suppressBuiltins
      ? "builtin"
      : undefined;

  // Build the resource loader ourselves so we can inject the bundled
  // pi-fff extension via additionalExtensionPaths while preserving Pi's
  // default discovery of the agent dir. Mirrors the loader createAgentSession
  // would build by default (same cwd + agentDir), except for project trust.

  // Build the settings manager ourselves (same cwd + agentDir createAgentSession
  // would use) so we can raise Pi's transient-error retry budget. Pi's defaults
  // (3 retries ≈ 14s) are too short for per-minute rate-limit windows like
  // Fireworks' TPM limits, where a window can take ~60s to clear. We layer the
  // resolved retry block on top of the operator's settings.json via
  // applyOverrides — flags win, then their file config, then our defaults — so
  // we never clobber an explicit `retry` (or its `provider` sub-settings).
  //
  // The project (cwd) is UNTRUSTED unless the caller says otherwise. pi's SDK
  // defaults to trusted — only its CLI ever asks — and a trusted project's
  // `.pi/` is code and prompt: `.pi/extensions/*.ts` runs in this process
  // (holding the model key and GitHub token), `.pi/SYSTEM.md` replaces the
  // system prompt, `.pi/settings.json` can set the shell. The cwd is usually
  // a checkout of someone else's branch (a PR under review), so it must not
  // get any of that. This ONE instance goes to the loader and the session
  // too: the loader would otherwise build its own, trusted one.
  const settingsManager = SettingsManager.create(config.cwd, agentDir, {
    projectTrusted: config.trustProject === true,
  });
  const fileRetry: RetrySettings = {
    ...settingsManager.getGlobalSettings().retry,
    ...settingsManager.getProjectSettings().retry,
  };
  const retry = resolveRetrySettings(
    { maxRetries: config.maxRetries, baseDelayMs: config.retryBaseDelayMs },
    fileRetry,
  );

  const piConfig = config.piConfig;
  const mcpServers = piConfig?.mcpServers ?? {};
  const mcp =
    Object.keys(mcpServers).length > 0
      ? prepareMcp({
          servers: mcpServers,
          // The in-process host passes the turn's map; the CLI's own env IS the turn's.
          env: config.piEnv ?? process.env,
          sandbox: config.sandbox,
          logPath: join(agentDir, "mcp.log"),
          autoEnableCodemode: piConfig?.codemode?.enabled !== false,
        })
      : undefined;
  // prepareMcp has copied out every value the transports need. pi's bash tool
  // spawns with {...process.env} (and gondolin's forwards that env into the
  // guest), so on the CLI the names go now, before anything the model drives
  // exists. The model provider's credential stays: pi reads it per request.
  if (deps.ownsProcessEnv && mcpSecrets.size > 0) {
    const providerSource = await modelRuntime
      .checkAuth(model.provider)
      .then((a) => a?.source)
      .catch(() => undefined);
    for (const name of mcpSecrets) if (name !== providerSource) delete process.env[name];
  }
  // codemode / tool_search are loaded (inactive) whenever MCP servers are, so
  // pi can activate them for codemode / deferred servers — their tools are
  // unreachable otherwise. An explicit `false` keeps them out entirely.
  const codemodeEnabled = piConfig?.codemode?.enabled === true;
  const loadCodemode = codemodeEnabled || (mcp?.registered === true && piConfig?.codemode?.enabled !== false);
  const toolSearchEnabled = piConfig?.toolSearch === true;
  const loadToolSearch = toolSearchEnabled || (mcp?.registered === true && piConfig?.toolSearch !== false);
  const piFactories: ExtensionFactory[] = [];
  if (loadCodemode) {
    piFactories.push(
      createCodemodeExtension({
        mode: piConfig?.codemode?.mode,
        inlineBudget: piConfig?.codemode?.inlineBudget,
        models: piConfig?.codemode?.models,
      }),
    );
  }
  if (loadToolSearch) piFactories.push(createToolSearchExtension());
  if (mcp) piFactories.push(...mcp.factories);
  // Both register inactive. `defaultTools` with `+name` adds them to whatever
  // the selection is; it is ignored when built-ins are off (noTools) or an
  // explicit tool list is given, so those cases name them in `tools` instead.
  const activate = [codemodeEnabled ? "codemode" : undefined, toolSearchEnabled ? "tool_search" : undefined].filter(
    (t): t is string => t !== undefined,
  );
  let sessionTools = config.tools;
  let activateByDefault = false;
  if (activate.length > 0) {
    if (sessionTools) sessionTools = [...sessionTools, ...activate.filter((t) => !sessionTools!.includes(t))];
    else if (noToolsMode) sessionTools = activate.map((t) => `+${t}`);
    else activateByDefault = true;
  }
  // The resource loader's reload() re-reads settings from disk, which drops
  // every applyOverrides() made before it — so these go on before the reload
  // (for what the loader itself reads) AND again after it (for the session).
  // Order: our retry defaults, then the harness's pi settings (an operator's
  // `retry` there wins), then the codemode / tool_search activation.
  const applyRunOverrides = () => {
    settingsManager.applyOverrides({ retry });
    if (piConfig?.settings) settingsManager.applyOverrides(piConfig.settings as never);
    if (activateByDefault) settingsManager.applyOverrides({ defaultTools: activate.map((t) => `+${t}`) });
  };
  applyRunOverrides();
  const extensionPaths = (piConfig?.extensionPaths ?? []).map((p) => resolve(p));

  const warmingVeto = cacheWarmingVeto(settingsManager.getGlobalSettings().cacheWarming);
  // Tool calls only happen inside session.prompt(), after the emitter below
  // exists, so the gate can emit through a late-bound reference.
  let emitPolicyEvent: ((e: EmitterRecord) => void) | undefined;
  const policyGate = commandPolicyGate(
    config.commandPolicy,
    // Under gondolin the model's commands see the guest mount, not the host path.
    sandbox.backend === "gondolin" ? GUEST_WORKSPACE : config.cwd,
    (e) => emitPolicyEvent?.(e),
    // `host` measures against the cwd's parent by default (the workspace root
    // on docker/none). gondolin mounts only the cwd, so nothing above the
    // guest mount is workspace.
    sandbox.backend === "gondolin" ? { hostRoot: GUEST_WORKSPACE } : {},
  );
  const resourceLoader = new DefaultResourceLoader({
    cwd: config.cwd,
    agentDir,
    settingsManager,
    additionalExtensionPaths: [...(fileSearch.packageDir ? [fileSearch.packageDir] : []), ...extensionPaths],
    extensionFactories: [warmingVeto, policyGate, ...piFactories].filter((f) => f !== undefined),
    // Operator-mapped skill folders (e.g. --skill ~/.claude/skills). Additive
    // even when noSkills is true (Pi semantics): --skill X --no-skills loads
    // exactly X and nothing from default discovery.
    additionalSkillPaths: skills.additionalSkillPaths,
    noSkills: skills.noSkills,
    // The host's persona travels as text, never as a file the host writes into
    // the (agent-writable) workspace; it takes the place such a file had.
    ...(config.agentContext?.content
      ? {
          agentsFilesOverride: (base: { agentsFiles: Array<{ path: string; content: string }> }) => ({
            agentsFiles: withAgentContext(base.agentsFiles, config.agentContext, config.cwd, agentDir),
          }),
        }
      : {}),
  });
  await resourceLoader.reload();
  applyRunOverrides();

  // A load failure (e.g. missing native binary for this platform) is
  // collected, not thrown — downgrade to a skip and warn so the run
  // continues on Pi's built-in find/grep.
  if (fileSearch.status === "configured" && fileSearch.packageDir) {
    const loadError = resourceLoader
      .getExtensions()
      .errors.find((e) => e.path.startsWith(fileSearch.packageDir!));
    if (loadError) {
      fileSearch.status = "skipped";
      fileSearch.reason = "resolve-failed";
      fileSearch.message = `pi-fff failed to load: ${loadError.error}`;
      fileSearch.toolNames = [];
      warn(`file-search extension disabled (resolve-failed): ${loadError.error}`);
    }
  }
  // An extension the harness staged but pi could not load leaves its tools
  // out of the run; loud, but not fatal, like pi-fff above.
  for (const e of resourceLoader.getExtensions().errors) {
    if (extensionPaths.some((p) => e.path.startsWith(p))) warn(`extension failed to load (${e.path}): ${e.error}`);
  }

  const { session } = await createAgentSession({
    cwd: config.cwd,
    agentDir,
    model,
    thinkingLevel: config.thinking,
    sessionManager,
    settingsManager,
    modelRuntime,
    resourceLoader,
    tools: sessionTools,
    noTools: noToolsMode,
    customTools: [
      // Gate-timeout wraps the gondolin bash, or — when Pi's host built-ins are
      // active — supplies a wrapped host bash (built with the same settings Pi
      // uses) that supersedes the built-in by name. No-op when unset.
      ...applyGateTimeout(
        sandbox.customTools,
        config.gateTimeoutSeconds,
        noToolsMode
          ? undefined
          : () =>
              createBashToolDefinition(config.cwd, {
                commandPrefix: settingsManager.getShellCommandPrefix(),
                shellPath: settingsManager.getShellPath(),
              }),
      ),
      ...github.customTools,
      ...webSearch.customTools,
    ],
  });

  // Telemetry observes the raw event stream below. Built after the session so
  // it can stamp spans with the real sessionId. When disabled this is a cheap
  // no-op that imports no OTEL SDK; init failures degrade to a skip + warning.
  const telemetry = await createTelemetry({
    config: telemetryConfig,
    sessionId: session.sessionId,
    model: config.model,
    sandboxBackend: sandbox.backend,
    onWarn: warn,
  });

  const emitter = new Emitter(
    {
      sessionId: session.sessionId,
      cwd: config.cwd,
      startedAt: new Date().toISOString(),
    },
    deps.sink,
  );

  emitter.sessionHeader();
  emitPolicyEvent = (e) => emitter.event(e);
  emitter.event({
    type: "sandbox_status",
    backend: sandbox.backend,
    status: sandbox.status,
  });
  emitter.event({
    type: "extension_status",
    extension: "github",
    status: github.status,
    reason: github.reason,
    message: github.message,
    profile: github.profile,
    toolCount: github.toolNames.length,
  });
  emitter.event({
    type: "extension_status",
    extension: "web-search",
    status: webSearch.status,
    reason: webSearch.reason,
    message: webSearch.message,
    provider: webSearch.provider,
    toolCount: webSearch.toolNames.length,
    maxCalls: webSearch.maxCalls,
  });
  emitter.event({
    type: "extension_status",
    extension: "file-search",
    status: fileSearch.status,
    reason: fileSearch.reason,
    message: fileSearch.message,
    mode: fileSearch.mode,
    toolCount: fileSearch.toolNames.length,
  });
  // Pi emits no skill-specific event, so we synthesize one from the resource
  // loader's discovery. Gated (status !== "default" OR ≥1 skill discovered) so
  // a default run in a clean env stays silent and the JSONL fixtures stay valid.
  const skillsStatus = buildSkillsStatusEvent(
    skills,
    resourceLoader.getSkills().skills.map((s) => ({
      name: s.name,
      source: s.filePath,
      modelInvocable: !s.disableModelInvocation,
    })),
  );
  if (skillsStatus) {
    emitter.event(skillsStatus as unknown as EmitterRecord);
  }

  // Only surfaced when telemetry was actually requested (enabled, or explicitly
  // --no-otel). A silent default run emits nothing here, so the existing JSONL
  // fixtures stay valid (AGENTS.md rule #2).
  if (telemetryConfig.enabled || telemetryConfig.reason === "disabled-by-flag") {
    emitter.event({
      type: "extension_status",
      extension: "telemetry",
      status: telemetry.status,
      reason: telemetry.reason,
      message: telemetry.message,
      includeContent: telemetryConfig.includeContent,
    });
  }

  // Gated like skills: only a run whose pi config names codemode/tool_search,
  // or whose MCP servers loaded them, gets a record, so fixtures stay valid.
  if (piConfig?.codemode !== undefined || piConfig?.toolSearch !== undefined || loadCodemode || loadToolSearch) {
    emitter.event({
      type: "extension_status",
      extension: "codemode",
      status: loadCodemode ? "configured" : "skipped",
      reason: loadCodemode ? undefined : "disabled",
      // "default": active from the first prompt; "mcp": pi activates it when
      // a codemode-exposure server connects.
      activation: codemodeEnabled ? "default" : loadCodemode ? "mcp" : undefined,
      mode: loadCodemode ? (piConfig?.codemode?.mode ?? "on") : undefined,
      inlineBudget: loadCodemode ? piConfig?.codemode?.inlineBudget : undefined,
      models: loadCodemode ? (piConfig?.codemode?.models ?? true) : undefined,
      toolSearch: loadToolSearch ? "configured" : "skipped",
    });
  }

  // session_start is what makes pi's MCP extension connect, and what pi
  // extensions expect before the first prompt; createAgentSession never emits
  // it. Only runs that carry a pi config are bound, so a default run's
  // extensions see exactly what they always did.
  const bindExtensions = config.piConfig !== undefined;
  let bound = false;
  const shutdownExtensions = async () => {
    if (!bound) return;
    bound = false;
    // dispose() does not emit session_shutdown, and that is the only thing
    // that closes MCP connections — a stdio server would outlive the run.
    // Bounded: a server that will not close must not hold the run open (a
    // stdio close is ~2.5 s at worst: stdin grace, SIGTERM, then SIGKILL).
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }),
        new Promise<void>((done) => {
          timer = setTimeout(() => {
            warn(`extension shutdown did not finish within ${SHUTDOWN_WAIT_MS} ms`);
            done();
          }, SHUTDOWN_WAIT_MS);
        }),
      ]);
    } catch (err) {
      warn(`extension shutdown failed: ${(err as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  };

  let sawError = false;
  // Only a terminal agent_end (willRetry === false) counts as the run finishing.
  // Pi emits an agent_end per internal run, and intermediate ones before an
  // auto-retry carry willRetry: true — treating those as terminal would let a
  // retryable failure masquerade as a clean finish.
  let terminalAgentEndSeen = false;

  // The most recent provider error observed on ANY agent_end (including
  // willRetry:true attempts). If the run degenerates into an empty synthesized
  // terminal (aborted mid retry-backoff), we resurface this so the real cause
  // (quota/auth/5xx) isn't swallowed as an empty completion. See terminal-error.ts.
  let capturedError: AgentMsg | undefined;

  // Step cap (config.maxSteps). Pi's SDK exposes no max-turns hook (agent-core's
  // `finishTurn` is not surfaced through createAgentSession), so we enforce the
  // cap from the event stream: count
  // completed turns and, once the agent has run maxSteps turns AND still
  // intends to continue (the just-finished turn executed tools), stop the loop
  // by aborting. The loop observes the abort signal and emits a normal
  // agent_end, so the run still terminates cleanly (exit 0). A gated
  // max_steps_reached event marks the truncation so consumers can tell a
  // capped run from a natural finish — suppressed entirely when no cap is hit,
  // keeping default-run JSONL fixtures byte-identical.
  let stepCount = 0;
  let maxStepsHit = false;

  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    // Pi dispatches listeners synchronously inside session.prompt(); an
    // uncaught throw here would reject prompt() and surface as fatal_error
    // instead of a clean agent_end. Contain it so a subscriber bug can never
    // convert a finished run into a failure.
    try {
      telemetry.onEvent(event);
      emitter.event(event as unknown as Record<string, unknown> & { type: string });

      // A call a codemode script made (parentToolCallId) failed INSIDE the
      // script, which may have caught it; only the script's own result counts.
      if (event.type === "tool_execution_end" && event.isError && !event.parentToolCallId) {
        sawError = true;
      }
      if (event.type === "agent_end") {
        if (!event.willRetry) terminalAgentEndSeen = true;
        // Remember a provider error from this attempt — even a retryable one,
        // since a later abort can strand the run before a terminal agent_end.
        const err = tailAssistantError(event.messages);
        if (err) capturedError = err;
      }
      if (event.type === "turn_end") {
        stepCount++;
        // toolResults.length > 0 ⇒ this turn ran tools ⇒ the agent will start
        // another turn. A turn with no tool calls is the final answer; the loop
        // is already exiting, so there is nothing to cap (and emitting the event
        // would be a false positive).
        if (
          config.maxSteps !== undefined &&
          !maxStepsHit &&
          stepCount >= config.maxSteps &&
          event.toolResults.length > 0
        ) {
          maxStepsHit = true;
          emitter.event({
            type: "max_steps_reached",
            maxSteps: config.maxSteps,
            steps: stepCount,
          });
          // Fire-and-forget: abort() sets the abort signal synchronously (via
          // agent.abort()) before returning, which is all we need here — the
          // loop is currently awaiting this very listener, so awaiting abort()'s
          // waitForIdle() would deadlock. waitForIdle resolves rather than
          // rejects, but guard the floating promise anyway.
          void session.abort().catch(() => undefined);
        }
      }
    } catch (err) {
      warn(`event handler error (${event.type}): ${(err as Error).message}`);
    }
  });

  // Backpressure: the agent loop awaits its listeners, and this one runs after
  // the session's own (subscription order), so every event waits until the
  // sink has flushed what the listener above just wrote. Without it a slow
  // reader leaves serialized records queued in the heap — Pi applies the same
  // wait in its json mode (Pi #7395).
  const unsubscribeBackpressure = session.agent.subscribe(async () => {
    await emitter.drain();
  });

  // The caller's abort stops the loop the same way the step cap does: the
  // session is aborted and Pi ends with a normal agent_end. A signal that is
  // already aborted means the prompt is never sent at all.
  const onAbort = () => void session.abort().catch(() => undefined);
  try {
    if (deps.signal?.aborted) throw new Error("run aborted before the prompt was sent");
    deps.signal?.addEventListener("abort", onAbort, { once: true });
    if (bindExtensions) {
      bound = true;
      await session.bindExtensions({
        uiContext: headlessUi((message, type) => {
          // pi reports MCP failures only as notifications.
          mcp?.onNotify(message);
          if (type === "warning" || type === "error") warn(`pi: ${message}`);
        }),
        mode: "print",
        onError: (e) => warn(`extension error (${e.extensionPath}, ${e.event}): ${e.error}`),
      });
    }
    if (mcp) {
      await mcp.settled(MCP_CONNECT_WAIT_MS, deps.signal);
      emitter.event(mcp.statusEvent() as unknown as EmitterRecord);
    }
    if (deps.signal?.aborted) throw new Error("run aborted before the prompt was sent");
    await session.prompt(prompt, { expandPromptTemplates: false });
  } catch (err) {
    emitter.event({
      type: "fatal_error",
      error: { name: (err as Error).name, message: (err as Error).message },
    });
    unsubscribe();
    unsubscribeBackpressure();
    deps.signal?.removeEventListener("abort", onAbort);
    telemetry.recordFatal(err as Error);
    await telemetry.shutdown();
    await shutdownExtensions();
    session.dispose();
    await sandbox.close();
    return 1;
  }

  // Reliability backstop: guarantee exactly one terminal agent_end per run.
  // prompt() resolving is decoupled from agent_end — Pi can resolve without a
  // terminal agent_end (empty completion, or a retry aborted mid-backoff so the
  // only agent_end carried willRetry: true). Downstream keys on agent_end to
  // detect completion; synthesize one so it always arrives. On a normal finish
  // Pi already emitted the terminal agent_end, so this is skipped and default
  // JSONL fixtures stay byte-identical.
  if (!terminalAgentEndSeen) {
    let messages: AgentMsg[] = [];
    try {
      messages = session.messages as AgentMsg[];
    } catch {
      // Never let the terminal guarantee itself throw.
    }
    // If the run ended without a clean terminal answer but a provider error was
    // observed en route, make it the terminal message so downstream reports the
    // real cause instead of "empty completion — no usable output".
    messages = surfaceTerminalError(messages, capturedError);
    emitter.event({
      type: "agent_end",
      messages,
      willRetry: false,
      // Marks the fallback; absent on a Pi-native agent_end.
      synthesized: true,
    });
  }

  // Synthesize a usage snapshot from the session stats. Pi's event stream
  // does not carry per-event token/cost; lastlight reads this terminal event.
  try {
    const stats = session.getSessionStats();
    telemetry.recordSessionStats(stats);
    emitter.event({
      type: "usage_snapshot",
      stats: {
        userMessages: stats.userMessages,
        assistantMessages: stats.assistantMessages,
        toolCalls: stats.toolCalls,
        toolResults: stats.toolResults,
        tokens: stats.tokens,
        cost: stats.cost,
      },
    });
  } catch (err) {
    emitter.event({
      type: "usage_snapshot_error",
      error: { message: (err as Error).message },
    });
  }

  unsubscribe();
  unsubscribeBackpressure();
  deps.signal?.removeEventListener("abort", onAbort);
  await telemetry.shutdown();
  await shutdownExtensions();
  session.dispose();
  await sandbox.close();

  if (sawError && !terminalAgentEndSeen) return 1;
  return 0;
}

/**
 * A UI context for a run with no UI: every dialog answers "nothing", every
 * widget call is dropped, and notifications go to `notify`. pi's own no-op
 * context is not exported, and it would swallow the notifications too.
 */
function headlessUi(notify: (message: string, type?: "info" | "warning" | "error") => void): ExtensionUIContext {
  const target: Record<PropertyKey, unknown> = { notify };
  return new Proxy(target, {
    get(t, prop) {
      if (prop in t) return t[prop];
      // Not a thenable: something awaiting the context must not hang on it.
      if (prop === "then") return undefined;
      return () => undefined;
    },
  }) as unknown as ExtensionUIContext;
}

function buildSessionManager(config: RunConfig): SessionManager {
  if (config.noSession) {
    return SessionManager.inMemory(config.cwd);
  }
  return SessionManager.create(config.cwd, config.sessionDir);
}
