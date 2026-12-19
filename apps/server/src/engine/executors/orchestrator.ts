import { basename, dirname, join, relative } from "path";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { resolveAuthFile } from "../oauth.js";
import { randomUUID } from "crypto";
import {
  getBotName,
  getGateConfig,
  getPiConfig,
  getPiExtensionFile,
  getRuntimeConfig,
  getSandboxTimeouts,
  type SandboxBackend,
} from "../../config/config.js";
import { isProjectTrusted } from "lastlight-shared/pi-config";
import { getMcpTokenProvider } from "../mcp-token-provider.js";
import {
  PI_CONFIG_ENV,
  hasPiRun,
  preparePiTurn,
  readFrozenPiConfig,
  withDroppedServers,
  type PiTurn,
} from "./pi-turn.js";
import {
  agentGitIdentityEnv,
  sandboxFor,
  type EgressPolicy,
  type PrePopulateSpec,
  type ProvisionResult,
  type Sandbox,
  type SandboxEvent,
  type SandboxFactory,
  type RunAgentOpts,
} from "../../sandbox/sandbox.js";
import { SANDBOX_IMAGE_QA } from "../../sandbox/index.js";
import { SandboxAbortedError } from "../../sandbox/abort.js";
import { defaultAllowlist, mergeAllowlist } from "../../sandbox/egress-allowlist.js";
import { providerEndpointOverrides } from "../../config/provider-registry.js";
import { COMMAND_POLICY_ENV } from "agentic-pi/dist/command-policy.js";
import {
  AGENTIC_PROFILE_FOR,
  agentContextFor,
  provideAgentContext,
  type ExecutorConfig,
  type ExecutionResult,
  type GitSandboxAccess,
} from "../github/profiles.js";
import {
  ImageAllowlist,
  parseServiceSpec,
  ServiceSet,
  type ServiceSpec,
} from "lastlight-shared/sandbox-services";
import { AgenticShim } from "../event-shim.js";
import { QuotaExceededError } from "../../sandbox/k8s/quota.js";
import type { ResourceUsage } from "../../sandbox/resource-usage.js";
import { projectSlugForCwd, transcriptRelativePath } from "../../session-log.js";
import type { Span } from "@opentelemetry/api";
import { recordError, recordExecutionMetrics, setSpanAttributes } from "../../telemetry/index.js";
import { AgentSpanTree, recordPiEvent } from "../../telemetry/pi-events.js";
import { OI, llmTokenAttributes } from "../../telemetry/openinference.js";
import { logger } from "../../logging/logger.js";
import { appendFileSync, chmodSync, readFileSync, rmSync } from "fs";
import { ensureAgentDir, removeAgentPath, writeAgentFile } from "../../sandbox/agent-fs.js";
import { gitAuthEnv } from "agentic-pi/dist/extensions/github/credentials.js";
import {
  CLAUDE_CODE_DEFAULTS,
  CLAUDE_CODE_NEEDS_DOCKER,
  CLAUDE_CODE_NOT_INSTALLED,
  claudeCodeModelId,
  isClaudeCodeModel,
  CLAUDE_CODE_NOT_SHARED,
  warnClaudeCodeLocalOnly,
} from "../claude-code/model-ref.js";
import { runClaudeCodeSession, type ClaudeCodeExecPort, type ClaudeCodeOutcome } from "../claude-code/session.js";
import { findTokenLeak, redactInSandbox, scanTreeForToken, scrubToken } from "../claude-code/leak-scan.js";
import { NotesRefusedError, NotesSecretError, publishClaudeNotes, readNotesDir } from "../claude-code/publish-notes.js";
import { UNTRUSTED_CLOSE, UNTRUSTED_OPEN } from "../screen/screen.js";
import { GitHubClient } from "agentic-pi/dist/extensions/github/client.js";
import { containsSecret, redactSecrets, redactSecretsDeep } from "../../security/secret-redaction.js";
import {
  DEFAULT_MODEL,
  RunResultAccumulator,
  coerceThinking,
  emptyResult,
  finalizeFromRunResult,
  harvestArtifactsOut,
  harvestChangedArtifactsOut,
  resolveSessionsDir,
  serverArtifacts,
  skillBundleKey,
  snapshotArtifacts,
  stageArtifactsIn,
  UnsafeBundlePathError,
} from "./shared.js";

const log = logger("executor");

/**
 * The **Sandbox orchestrator** — the deep module that owns one agent/command
 * run end-to-end behind the {@link Sandbox} port. It is written ONCE and is
 * identical for every backend; the per-backend `executeDocker` / `executeSmol`
 * / `executeInProcess` twins it replaced are gone.
 *
 *   - {@link withSandbox} is the bracket: build the adapter → provision →
 *     (work) → dispose. Errors from provision (e.g. docker unavailable)
 *     propagate; dispose always runs once provisioned.
 *   - {@link runSandboxedAgent} runs one agent turn: skill staging,
 *     build-artifact stage/harvest, the `RunResultAccumulator` + shim +
 *     `recordPiEvent` event loop, session-id notify, and the single converged
 *     fallback path.
 *   - {@link runSandboxedCommand} runs a deterministic command/script and
 *     mirrors it to a session jsonl.
 *
 * Egress is computed once here as an intent-only {@link EgressPolicy} and
 * handed to the adapter at construction.
 */

/** Shared run context threaded into the orchestrator by the executors. */
/** Run once the workspace exists, before any turn (see `AgentRunOpts.afterProvision`). */
export type AfterProvision = (workspace: { hostAgentCwd: string; hostStateDir?: string; backend: string }) => Promise<void>;

export interface SandboxRunContext {
  config: ExecutorConfig;
  taskId: string;
  stateDir: string;
  backend: SandboxBackend;
  /**
   * Env forwarded into the sandbox (minted GITHUB_TOKEN, endpoint overrides,
   * OTEL, …). Never a model credential — see {@link credentialsFor}.
   */
  env: Record<string, string>;
  /**
   * Resolve the model credential for ONE agent turn, from that turn's own model
   * (a fan-out branch may differ from the phase). Handed to the adapter as
   * `RunAgentOpts.credentialEnv`; commands never receive it. Absent (tests,
   * embedders) ⇒ no credential is attached.
   */
  credentialsFor?: (model: string) => Promise<Record<string, string>>;
  prePopulate?: PrePopulateSpec;
  access?: GitSandboxAccess;
  /** `transcriptPath` is relative to the sessions dir — see `transcriptRelativePath`. */
  onSessionId?: (sessionId: string, transcriptPath?: string) => void;
  /**
   * The agent phase's own `timeout_seconds` (resolved by the engine and passed
   * on `AgentRunOpts.timeoutSeconds`). Wins over `sandbox.agentTimeoutSeconds`;
   * absent ⇒ that config value. Never a code literal (issue #385).
   */
  agentTimeoutSeconds?: number;
  /** Test seam — substitute a FakeSandbox. Defaults to {@link sandboxFor}. */
  sandboxFactory?: SandboxFactory;
  /**
   * The run's minted GitHub token, HOST-side only (never in `env` for a
   * claude-code phase): Last Light publishes such a phase's notes with it.
   */
  hostGitToken?: string;
  /**
   * Stops this turn or command early — a cancelled durable run or a timed-out
   * step (#435). Passed to the adapter (`sandbox/abort.ts`); an aborted agent
   * turn returns `stopReason: "aborted"`.
   * A `claude-code` turn does not observe it yet: it stops at its own timeout
   * or when the sandbox is disposed.
   */
  signal?: AbortSignal;
  /** {@link AgentRunOpts.afterProvision}: run once the workspace exists, before any turn. */
  afterProvision?: AfterProvision;
}

/**
 * The core-side extension of the engine's `ExecutorConfig`: the run's effective
 * (repo-clamped) `gate.timeoutSeconds`, set once per run by `runWorkflow` and
 * carried through the engine's config spreads untouched (issue #385).
 */
export type RunExecutorConfig = ExecutorConfig & { gateTimeoutSeconds?: number };

/**
 * The gate budget to hand agentic-pi for this run: the run's effective value
 * when `runWorkflow` set one, else the operator's resolved `gate.timeoutSeconds`
 * (a direct `executeAgent` call outside a workflow run). Always a config value.
 */
export function gateTimeoutFor(config: ExecutorConfig): number {
  const own = (config as RunExecutorConfig).gateTimeoutSeconds;
  return typeof own === "number" && Number.isFinite(own) && own > 0 ? own : getGateConfig().timeoutSeconds;
}

/**
 * Compute the run's intent-only egress policy once: `unrestricted` for a phase
 * that opted out, otherwise the default allowlist merged with any OTEL
 * collector hosts. Each adapter translates this to its own mechanism.
 */
export function egressPolicyFor(config: ExecutorConfig): EgressPolicy {
  if (config.unrestrictedEgress) return { unrestricted: true, hosts: [] };
  const extraHosts =
    config.otel?.enabled && config.otel.forwardToSandbox ? config.otel.collectorHosts : [];
  return { unrestricted: false, hosts: mergeAllowlist(defaultAllowlist(), extraHosts) };
}

/**
 * The backends that implement dependency services (`docs/plans/sandbox-services`,
 * decision 8). The two container backends are what real deployments run; the rest warn
 * once and proceed without, which lands the run exactly where it is today.
 */
export const SERVICE_CAPABLE_BACKENDS: ReadonlySet<SandboxBackend> = new Set([
  "docker",
  "kubernetes",
]);

/**
 * Admit the phase's declared services against the operator's bounds — the services
 * counterpart to {@link egressPolicyFor}, computed once per run.
 *
 * `config.services` is the RAW declaration map carried through from the repo's merged
 * config (plain data, so it survives JSON persistence and resume), so this is also where
 * it is parsed. A declaration that no longer parses is skipped rather than thrown on:
 * it was already validated and warned about at the config layer, and a repo's config can
 * never fail a run.
 *
 * SET-level rules (the flat port space, the count ceiling) belong to `ServiceSet`, which
 * is the only place a phase's whole port space is visible.
 */
export function servicesFor(config: ExecutorConfig): ServiceSet {
  const declared = config.services;
  if (!declared || Object.keys(declared).length === 0) return ServiceSet.empty();

  const specs: ServiceSpec[] = [];
  for (const [name, raw] of Object.entries(declared)) {
    const spec = parseServiceSpec(name, raw);
    if (spec) specs.push(spec);
  }
  if (specs.length === 0) return ServiceSet.empty();

  const { set, violations } = ServiceSet.create(specs, {
    allowlist: ImageAllowlist.of(config.serviceBounds?.allowedImages),
    maxServices: config.serviceBounds?.maxServices ?? 0,
  });
  for (const v of violations) {
    log.warn("service dropped", { service: v.name, reason: v.reason });
  }
  return set;
}

/**
 * How a phase discovers its services. Everything is on `localhost` — one shared network
 * namespace — so only the port varies. The LISTEN side is published because that is the
 * port to dial: when a mapping is remapped, a forwarder owns it and the service's own
 * port is an implementation detail.
 */
export function serviceEnv(services: ServiceSet): Record<string, string> {
  if (services.isEmpty) return {};
  const map: Record<string, number[]> = {};
  for (const s of services.specs) map[s.name] = s.ports.map((p) => p.listen);
  return { LASTLIGHT_SERVICES: JSON.stringify(map) };
}

/** The backends that run a container image a sandbox profile can replace (issue #179). */
export const PROFILE_CAPABLE_BACKENDS: ReadonlySet<SandboxBackend> = new Set(["docker", "kubernetes"]);

/**
 * The image a step's sandbox runs. The browser-QA image wins for a
 * `sandboxImage: "qa"` step (profiles don't cover it yet), then the run's
 * sandbox profile on a backend that runs images, else the backend's own default
 * (`undefined`). Other backends warned at config load and run stock.
 */
export function sandboxImageFor(config: ExecutorConfig, backend: SandboxBackend): string | undefined {
  if (config.sandboxImage === "qa") return SANDBOX_IMAGE_QA;
  if (config.sandboxProfile && PROFILE_CAPABLE_BACKENDS.has(backend)) return config.sandboxProfile.image;
  return undefined;
}

/**
 * The provision → work → dispose bracket. Builds the adapter via the factory
 * (or the injected one), provisions the workspace, runs `fn`, and disposes in a
 * `finally` once provisioned. A provision failure propagates to the caller (it
 * is not a workspace we ever provisioned, so there is nothing to dispose).
 */
export async function withSandbox<T>(
  ctx: SandboxRunContext,
  fn: (sandbox: Sandbox, provisioned: ProvisionResult) => Promise<T>,
): Promise<T> {
  const factory = ctx.sandboxFactory ?? sandboxFor;
  let services = servicesFor(ctx.config);
  if (!services.isEmpty && !SERVICE_CAPABLE_BACKENDS.has(ctx.backend)) {
    // Degrade, never fail: the agent then hits the same missing-service wall it hits
    // today and records the same `constraint:` note (design decision 9).
    log.warn("backend does not support services — running without them", {
      backend: ctx.backend,
      services: services.specs.map((s) => s.name),
    });
    services = ServiceSet.empty();
  }
  const sandbox = factory(ctx.backend, {
    taskId: ctx.taskId,
    egress: egressPolicyFor(ctx.config),
    env: { ...ctx.env, ...serviceEnv(services) },
    services,
    stateDir: ctx.stateDir,
    sandboxDir: ctx.config.sandboxDir,
    repoSubdir: ctx.config.repoSubdir,
    imageName: sandboxImageFor(ctx.config, ctx.backend),
    otel: ctx.config.otel,
  });
  // Nothing is provisioned for work that is already cancelled.
  if (ctx.signal?.aborted) throw new SandboxAbortedError("sandbox", ctx.signal.reason);
  let provisioned: ProvisionResult | undefined;
  try {
    provisioned = await sandbox.provision(ctx.prePopulate);
    await ctx.afterProvision?.({
      hostAgentCwd: provisioned.hostAgentCwd,
      hostStateDir: provisioned.hostStateDir,
      backend: ctx.backend,
    });
    return await fn(sandbox, provisioned);
  } finally {
    if (provisioned) await sandbox.dispose();
  }
}

/**
 * Deliver the run's agent context (the bot's persona + hard rules) to the agent
 * as `AGENTS.md`.
 *
 * ONE composition, two deliveries. The text comes from {@link agentContextFor},
 * which prefers the value the runner resolved for this run — the only one that
 * includes the target repo's additive `agent-context/*.md` (issue #180) — and
 * falls back to the module-level loader when no repo layer applies. Composing it
 * here rather than in each delivery path is what keeps the host-shared and
 * kubernetes backends from drifting apart, and what stops a repo's own
 * `security.md` sneaking in unfiltered: the additive-only rule was applied once,
 * upstream, to the value we are handed.
 *
 *   - host-shared backends (docker/gondolin/none/smol): written into the
 *     workspace ROOT, a sibling of any checkout — never into the checkout, so a
 *     repo-write phase's `git add -A` can't commit the bot's own persona.
 *
 *     **Why the agent still sees it, one level above its cwd.** pi's resource
 *     loader walks UP from `cwd` collecting `AGENTS.md`/`CLAUDE.md` and INLINES
 *     each one into the system prompt at session construction (see
 *     `DefaultResourceLoader.getAgentsFiles`). That walk runs in whichever
 *     process hosts pi — the harness itself on gondolin/none, the container on
 *     docker/smol — as a plain `fs.readFileSync`. The agent never reads the file
 *     with a tool, so **the sandbox's mount boundary is irrelevant to it**. This
 *     is the whole reason gondolin works despite mounting ONLY `cwd`: `AGENTS.md`
 *     arrives as prompt text, not as a readable path. Contrast `stageSkills`,
 *     which DOES have to stage gondolin's bundle under `cwd` — a `SKILL.md` is
 *     read on demand *by the agent*, through the sandboxed `read` tool, and
 *     `toGuestPath` throws "path escapes workspace" for anything above `cwd`.
 *     The invariant this delivery depends on is therefore
 *     `hostWorkspaceDir` being an ANCESTOR of `hostAgentCwd`
 *     (`tests/sandbox/agent-context-visibility.test.ts` pins it; the pi-side half
 *     is pinned by `packages/agentic-pi/test/context-file-walk.test.ts`).
 *
 *     An empty context writes no file. The docker sandbox image's entrypoint has
 *     a baked `cat /app/agent-context/*.md > $WORKSPACE/AGENTS.md` fallback for
 *     that case — but it covers **docker only** (`deploy/sandbox-entrypoint.sh`
 *     runs for no other backend), so it is not what makes gondolin work.
 *   - kubernetes: `hostWorkspaceDir` is an in-pod path that doesn't exist on the
 *     harness host, so a write here would always ENOENT. The adapter takes the
 *     text through the {@link provideAgentContext} sink instead and serves it
 *     over its own per-run init-fetch channel (see `KubernetesSandbox.runAgent`).
 *     Offered even when empty, so the adapter never falls back to re-composing a
 *     value we have already resolved.
 *
 * Best-effort: a failure here degrades the agent's context, it must never fail
 * the phase.
 */
function deliverAgentContext(sandbox: Sandbox, ctx: SandboxRunContext, prov: ProvisionResult): void {
  try {
    const md = agentContextFor(ctx.config);
    if (ctx.backend === "kubernetes") {
      provideAgentContext(sandbox, md);
      return;
    }
    if (md) writeFileSync(join(prov.hostWorkspaceDir, "AGENTS.md"), md);
  } catch (err: unknown) {
    log.warn("Could not deliver AGENTS.md", { err });
  }
}

/**
 * Whether this turn's checkout may supply its own pi config (`.pi/`): the
 * operator's `pi.trustProject` for the checked-out repo, and never a fork PR's
 * head (`headFetchRef` is set exactly for forks, as `repoCacheFor` relies on).
 * No checkout, nothing to trust.
 */
export function projectTrustFor(prePopulate: PrePopulateSpec | undefined): boolean {
  return isProjectTrusted(getPiConfig().trustProject, prePopulate, Boolean(prePopulate?.headFetchRef));
}

/** How much longer than the turn's own timeout an MCP OAuth token must stay valid. */
const MCP_TOKEN_VALIDITY_MARGIN_SECONDS = 300;

/**
 * Resolve this turn's pi configuration (the workflow's, frozen at dispatch as
 * `config.piConfig`): `${VAR}` values, OAuth tokens through the seam
 * (`setMcpTokenProvider`), and the extensions staged per backend. A
 * server or extension that can't be had is left out and logged; the turn's
 * execution row records it (`withDroppedServers`). Undefined when the workflow
 * has no pi configuration.
 */
async function piTurnFor(
  sandbox: Sandbox,
  config: ExecutorConfig,
  timeoutSeconds: number,
  taskId: string,
): Promise<PiTurn | undefined> {
  const frozen = readFrozenPiConfig(config.piConfig);
  if (!frozen) return undefined;
  const turn = await preparePiTurn(frozen, {
    env: process.env,
    tokenProvider: getMcpTokenProvider(),
    // Only to check the server is still configured (name + url); the sign-in
    // itself uses the url + oauth block frozen at dispatch.
    liveServer: (name) => getPiConfig().mcp.servers[name],
    minValiditySeconds: timeoutSeconds + MCP_TOKEN_VALIDITY_MARGIN_SECONDS,
    // Read from the overlay at boot; a file removed since is dropped, not a failed copy.
    extensionFile: (name) => {
      const file = getPiExtensionFile(name);
      return file && existsSync(file) ? file : undefined;
    },
    stageExtensions: (paths) => sandbox.stagePiExtensions(skillBundleKey(config), paths),
  });
  for (const d of turn.dropped) {
    log.warn("pi: left out of this turn", {
      taskId,
      phase: config.telemetry?.phaseName,
      kind: d.kind,
      name: d.name,
      reason: d.reason,
    });
  }
  return turn;
}

/**
 * The turn's pi config, routed per backend: the in-process adapter takes it as
 * `run()` options (`piConfig` + `piEnv`, never `process.env`); a container's
 * agentic-pi reads the JSON from `AGENTIC_PI_PI_CONFIG` (no secrets — it goes
 * on the `docker exec` argv), the secret values from the first line of its
 * stdin (`piSecrets`, never env: `/proc/<pid>/environ` is readable by the
 * model's same-UID shell) and the extensions as `--extension` flags. The
 * model credential stays in `credentialEnv`, untouched.
 */
function piDelivery(
  turn: PiTurn | undefined,
  backend: SandboxBackend,
  credentialEnv: Record<string, string> | undefined,
): {
  sandboxEnv: Record<string, string>;
  opts: Pick<RunAgentOpts, "piConfig" | "piEnv" | "piExtensionPaths" | "piSecrets">;
} {
  if (!turn) return { sandboxEnv: {}, opts: {} };
  if (backend === "none" || backend === "gondolin") {
    const piConfig = { ...turn.run, ...(turn.extensionPaths.length ? { extensionPaths: turn.extensionPaths } : {}) };
    return {
      sandboxEnv: {},
      opts: {
        ...(hasPiRun(piConfig) ? { piConfig } : {}),
        ...(Object.keys(turn.env).length ? { piEnv: turn.env } : {}),
      },
    };
  }
  // The model credential wins: a server's `${VAR}` naming it is refused at
  // load, and leaving it out of the frame keeps a gateway placeholder from ever
  // being shadowed by a server's value of the same name.
  const piSecrets = Object.fromEntries(Object.entries(turn.env).filter(([k]) => !(credentialEnv && k in credentialEnv)));
  return {
    sandboxEnv: hasPiRun(turn.run) ? { [PI_CONFIG_ENV]: JSON.stringify(turn.run) } : {},
    opts: { piSecrets, ...(turn.extensionPaths.length ? { piExtensionPaths: turn.extensionPaths } : {}) },
  };
}

/**
 * Host path the server-mode artifact seam stages into / harvests from.
 *
 * Relocated runs (server mode + pre-cloned + docker/none/smol) put the docs at
 * the **workspace root** — a sibling of the checkout — so the agent's `git add
 * -A` can never see them; the agent reaches them via `../.lastlight/…`. Every
 * other case keeps the in-repo path: the repo checkout for pre-cloned
 * workflows, else the workspace root (non-pre-cloned clones into a subdir, so
 * the root is already outside the repo tree). The decision is computed once per
 * run in `durable/services.ts` (from the `{{issueDir}}` frozen at dispatch) and
 * carried on `config.buildAssetsRelocated` so this never
 * disagrees with the agent-facing `{{issueDir}}`.
 */
function hostRepoDirFor(
  prov: ProvisionResult,
  prePopulate: PrePopulateSpec | undefined,
  relocated: boolean,
): string {
  if (relocated) return prov.hostWorkspaceDir;
  return prePopulate ? join(prov.hostWorkspaceDir, prePopulate.repo) : prov.hostWorkspaceDir;
}

/**
 * Options for {@link runAgentIn}.
 */
export interface AgentTurnOpts {
  /** The AGENT span this turn's turn/tool spans nest under. */
  span?: Span;
  /**
   * When the caller started counting. Defaults to now.
   *
   * {@link runSandboxedAgent} passes a timestamp taken BEFORE provisioning, so
   * a single-turn phase's `durationMs` keeps including its own provision — the
   * value every existing `executions` row, dashboard and eval scorecard already
   * carries. A fan-out branch passes its own start instead, because the
   * provision it shares with five siblings belongs to none of them.
   */
  startTime?: number;
  /**
   * The turn runs in a sandbox session shared with other turns (a fan-out).
   * A `claude-code` turn is refused there: every Claude session in one sandbox
   * would share the fixed tmux session, the done marker and the cleanup kill.
   */
  shared?: boolean;
}

/**
 * Run ONE agent turn inside an ALREADY-PROVISIONED sandbox.
 *
 * Extracted verbatim from {@link runSandboxedAgent}'s `withSandbox` callback so
 * a caller holding one provisioned workspace can run several turns in it —
 * sequentially or concurrently. It deliberately does NOT deliver `AGENTS.md` and
 * does NOT stage/harvest build assets: those are per-WORKSPACE, not per-turn,
 * and doing them per-turn under a fan-out is WP5's D3 (two concurrent harvests
 * of the same `architect-plan.md`, last writer wins) plus a torn `AGENTS.md`
 * from N concurrent identical `writeFileSync`s. Both wrappers below do them once.
 *
 * Skill staging IS per-turn, and safe: the bundle is keyed on
 * `skillBundleKey(config)` → `config.telemetry.phaseName`, which a fan-out sets
 * per branch, so branches never share a bundle directory.
 */
export async function runAgentIn(
  sandbox: Sandbox,
  prov: ProvisionResult,
  prompt: string,
  ctx: SandboxRunContext,
  opts: AgentTurnOpts = {},
): Promise<ExecutionResult> {
  const { config, access } = ctx;
  const span = opts.span;
  const startTime = opts.startTime ?? Date.now();
  const model = config.model || DEFAULT_MODEL;
  const includeContent = config.otel?.includeContent === true;
  const thinking = coerceThinking(config.variant);
  const profile = access ? AGENTIC_PROFILE_FOR[access.profile] : undefined;
  const sessionsDir = resolveSessionsDir(config);
  const claudeCode = isClaudeCodeModel(model);
  if (claudeCode && opts.shared) {
    return { success: false, output: "", turns: 0, durationMs: 0, stopReason: "error_fatal", error: CLAUDE_CODE_NOT_SHARED };
  }
  if (claudeCode) {
    warnClaudeCodeLocalOnly((m) => log.warn(m));
    const refusal = claudeCodeRefusal(sandbox, prompt, config.telemetry?.phaseName);
    if (refusal) return { success: false, output: "", turns: 0, durationMs: 0, stopReason: "error_fatal", error: refusal };
  }

  return await (async () => {
    log.info("Running agent", { taskId: ctx.taskId, sandbox: ctx.backend });

    // Stage this phase's skills (adapter decides symlink/copy + path mapping).
    let skillDirs: string[] | undefined;
    try {
      skillDirs = sandbox.stageSkills(skillBundleKey(config), config.skillPaths);
    } catch (err: unknown) {
      // A bundle root the checkout (or an earlier turn) made a symlink fails
      // the turn: staging through it would write outside the workspace.
      if (err instanceof UnsafeBundlePathError) {
        log.error("Refused to stage skills", { taskId: ctx.taskId, err });
        return { success: false, output: "", turns: 0, durationMs: Date.now() - startTime, stopReason: "error_fatal", error: err.message };
      }
      log.warn("Could not stage skills", { err });
    }

    const projectSlug = projectSlugForCwd(prov.agentCwd);
    const shim = new AgenticShim({
      homeDir: sessionsDir,
      projectSlug,
      model,
      initialPrompt: prompt,
      // For a fan-out branch this is the branch label, which is what makes the
      // six concurrent sessions of one phase tellable apart on disk.
      phase: config.telemetry?.phaseName,
    });
    const acc = new RunResultAccumulator();
    // OpenInference span tree (turn = LLM, tool = TOOL) nested under the active
    // `lastlight.agent.execute` (AGENT) span. No-ops when telemetry is off (span
    // undefined). The flat pi.* events (recordPiEvent) stay as a fallback.
    const tree = new AgentSpanTree({ parent: span, includeContent, model });
    let notifiedSessionId = false;
    // Every event is masked before anything records it: the accumulator (the
    // run's output, posted to GitHub), the transcript jsonl, the span tree and
    // the flat pi.* events all read this one copy. A credential reaches the
    // stream whenever the agent's shell prints its env.
    const onEvent = (raw: SandboxEvent): void => {
      const record = redactSecretsDeep(raw);
      acc.feed(record);
      shim.feed(record as Parameters<typeof shim.feed>[0]);
      tree.feed(record);
      recordPiEvent(record, {
        includeContent,
        surface: "agent",
        workflowName: config.telemetry?.workflowName,
        phaseName: config.telemetry?.phaseName,
        model,
      });
      if (record.type === "command_policy") {
        // One line per logged or blocked install/test call, keyed by phase, so
        // a policy can be priced from the logs before it is enforced (#403).
        log.info("command policy", {
          taskId: ctx.taskId,
          phase: config.telemetry?.phaseName,
          action: record.action,
          class: record.class,
          pattern: record.pattern,
          command: record.command,
        });
      }
      if (!notifiedSessionId && ctx.onSessionId && record.type === "session" && typeof record.id === "string") {
        notifiedSessionId = true;
        ctx.onSessionId(record.id, transcriptRelativePath(projectSlug, record.id));
      }
    };

    // OAuth credential store for model auth. Only the in-process adapters
    // (none/gondolin) run the model call host-side, so a host path resolves
    // there; the docker adapter ignores authFile (its model call is
    // in-container) and relies on the OAuth env tokens spliced in by the
    // executor. Pass the path only when the store actually exists so pure
    // API-key deployments never point agentic-pi at a phantom file.
    let authFile: string | undefined;
    if (ctx.backend === "none" || ctx.backend === "gondolin") {
      const candidate = resolveAuthFile(undefined, ctx.stateDir);
      if (existsSync(candidate)) authFile = candidate;
    }

    let returned;
    let piTurn: PiTurn | undefined;
    try {
      // The turn's model credential (#540): for a claude-code phase, its Claude token.
      const credentialEnv = await ctx.credentialsFor?.(model);
      if (claudeCode) {
        const ccConfig = getRuntimeConfig()?.claudeCode ?? CLAUDE_CODE_DEFAULTS;
        const token = process.env[ccConfig.tokenEnv] ?? "";
        // The token never reaches the dashboard, telemetry or the kept
        // transcript, even when the session printed it (an `env` tool call).
        // The raw final answer is remembered to check it before it is used.
        let lastAnswerRaw = "";
        // An attempt a usage limit stopped is resumed, once, from its kept
        // transcript; any other attempt starts a fresh session (and transcript).
        const resume = takeClaudeResume(ctx);
        const keep = claudeTranscriptKeeper(ctx);
        const port = sandbox.claudeCodePort!(ctx.taskId);
        // The CLI is opt-in at image build time, so say so plainly rather than
        // failing later as a session that never became ready.
        const cli = await port.exec(["sh", "-c", "command -v claude && command -v tmux"]).catch(() => null);
        if (!cli || cli.code !== 0) {
          tree.end();
          return await claudeCodeStop("error_fatal", CLAUDE_CODE_NOT_INSTALLED, "", shim, startTime, ctx, model);
        }
        let outcome: ClaudeCodeOutcome;
        try {
          outcome = await runClaudeCodeSession(port, {
          model: claudeCodeModelId(model),
          prompt: resume ? "continue" : prompt,
          ...(resume ? { resume } : {}),
          cwd: prov.agentCwd,
          ...(credentialEnv && Object.keys(credentialEnv).length > 0 ? { credentialEnv } : {}),
          skillDirs,
          memory: claudeMemory(ctx),
          config: ccConfig,
          timeoutSeconds: ctx.agentTimeoutSeconds ?? getSandboxTimeouts().agentTimeoutSeconds,
          onEvent: (e) => {
            const text = assistantText(e);
            if (text) lastAnswerRaw = text;
            onEvent(token ? (JSON.parse(scrubToken(JSON.stringify(e), token)) as SandboxEvent) : e);
          },
          onRawLine: (line) => keep(token ? scrubToken(line, token) : line),
        });
        } catch (err: unknown) {
          // Whatever the session got to write is checked on every way out.
          const leak = await claudeCodeLeaks(token, lastAnswerRaw, prov, port);
          if (leak) {
            tree.end();
            return await claudeCodeStop("error_secret_leak", leak, "", shim, startTime, ctx, model);
          }
          throw err;
        }
        const leak = await claudeCodeLeaks(token, lastAnswerRaw, prov, port);
        if (leak) {
          tree.end();
          return await claudeCodeStop("error_secret_leak", leak, outcome.sessionId ?? "", shim, startTime, ctx, model);
        }
        if (outcome.kind !== "done") {
          if (outcome.kind === "usage_limit") markClaudeResume(ctx, outcome.sessionId);
          tree.end();
          return await claudeCodeFailure(outcome, shim, startTime, ctx, model);
        }
        const publishStop = await publishClaudeNotesFor(ctx, prov, token);
        if (publishStop) {
          tree.end();
          return await claudeCodeStop(publishStop.stopReason, publishStop.error, outcome.sessionId, shim, startTime, ctx, model);
        }
        onEvent({ type: "agent_end" });
      } else {
        await syncOntoClaudeNotes(sandbox, prov, ctx);
        const timeoutSeconds = ctx.agentTimeoutSeconds ?? getSandboxTimeouts().agentTimeoutSeconds;
        piTurn = await piTurnFor(sandbox, config, timeoutSeconds, ctx.taskId);
        const pi = piDelivery(piTurn, ctx.backend, credentialEnv);
        returned = await sandbox.runAgent(
        ctx.taskId,
        prompt,
        {
          model,
          thinking,
          profile,
          authFile,
          ...(credentialEnv && Object.keys(credentialEnv).length > 0 ? { credentialEnv } : {}),
          sandboxEnv: {
            ...agentGitIdentityEnv(getRuntimeConfig()?.botLogin ?? `${getBotName()}[bot]`, ctx.env.GIT_TOKEN),
            // The container backends reach agentic-pi only through its env;
            // the in-process adapter takes `commandPolicy` below instead.
            ...(config.commandPolicy ? { [COMMAND_POLICY_ENV]: JSON.stringify(config.commandPolicy) } : {}),
            // Likewise the pi config (no secrets; see `piDelivery`).
            ...pi.sandboxEnv,
          },
          ...pi.opts,
          agentCwd: prov.agentCwd,
          skillDirs,
          webSearch: config.webSearch === true,
          webSearchProvider: config.webSearchProvider,
          trustProject: projectTrustFor(ctx.prePopulate),
          githubApiBaseUrl: config.githubApiBaseUrl,
          providers: providerEndpointOverrides(),
          timeoutSeconds,
          gateTimeoutSeconds: gateTimeoutFor(config),
          commandPolicy: config.commandPolicy,
          signal: ctx.signal,
        },
        onEvent,
      );
      }
    } catch (err: unknown) {
      // The single converged fallback path (was three near-identical catches).
      // A driver's error carries the agent's stderr tail, which can echo a
      // credential; this message is logged, persisted and may be posted.
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const durationMs = Date.now() - startTime;
      // A k8s ResourceQuota rejection is backpressure, not a sandbox failure:
      // a distinct stop reason lets the durable kernel park the run for capacity (spec/09-sandbox.md (Concurrency)).
      // An abort is the caller stopping the turn, not the sandbox failing.
      const aborted = ctx.signal?.aborted === true;
      const stopReason = aborted ? "aborted" : err instanceof QuotaExceededError ? "error_quota" : "error_sandbox";
      const tags = {
        "sandbox.backend": ctx.backend,
        model,
        success: false,
        stop_reason: stopReason,
        "workflow.name": config.telemetry?.workflowName,
        "phase.name": config.telemetry?.phaseName,
      };
      // A quota rejection is backpressure, not an error — don't pollute the
      // error telemetry with it (the run parks for capacity; see the outer .catch).
      if (!aborted && !(err instanceof QuotaExceededError)) recordError("agent", redactedError(err, msg), tags);
      recordExecutionMetrics("agent", { ...tags, durationMs });
      tree.end();
      const synthesizedId = await shim
        .finalizeWithFallback(emptyResult(stopReason, durationMs), `exec-${basename(ctx.taskId)}`, msg)
        .catch(() => null);
      return {
        success: false,
        output: "",
        turns: 0,
        error: msg,
        durationMs,
        sessionId: synthesizedId ?? undefined,
        stopReason,
      } satisfies ExecutionResult;
    }

    // Close any turn/tool spans still open before we decorate the agent span.
    tree.end();

    // Reconstruct the RunResult: the in-process adapter returns its
    // authoritative one; docker/smol return undefined → build from the
    // accumulated events. Either way prefer our compaction-proof per-message
    // accumulation when it carries token data.
    const result = returned ? redactSecretsDeep(returned) : acc.build(0);
    const better = acc.bestStats();
    if (better && (better.tokens?.total ?? 0) > 0) result.stats = better;

    const finalResult = finalizeFromRunResult(
      result,
      prompt,
      shim,
      startTime,
      // Which MCP servers the turn had (agentic-pi's `mcp` status) plus any the
      // harness left out, and why.
      withDroppedServers(acc.extensions(), piTurn?.dropped ?? []),
      acc.skills(),
      acc.toolError(),
      acc.endedOnToolCall(),
      acc.outputCapStop(),
    );
    // finalizeFromRunResult queues the transcript's result line without
    // waiting for it; a turn isn't over until its transcript is on disk, or a
    // reader (or a cleanup) right after the turn races the last write.
    await shim.flush();
    recordExecutionMetrics("agent", {
      "sandbox.backend": ctx.backend,
      model,
      success: finalResult.success,
      stop_reason: finalResult.stopReason,
      durationMs: finalResult.durationMs,
      costUsd: finalResult.costUsd,
      inputTokens: finalResult.inputTokens,
      outputTokens: finalResult.outputTokens,
      "workflow.name": config.telemetry?.workflowName,
      "phase.name": config.telemetry?.phaseName,
    });
    // Decorate the AGENT span with the run's total tokens + cost (so Phoenix
    // shows real figures, not $0) via the scrubber-bypassing path. input/output
    // text are content — gated behind LASTLIGHT_OTEL_INCLUDE_CONTENT.
    setSpanAttributes(span, {
      ...llmTokenAttributes({
        input: finalResult.inputTokens,
        output: finalResult.outputTokens,
        cacheRead: finalResult.cacheReadInputTokens,
        cacheWrite: finalResult.cacheCreationInputTokens,
        cost: finalResult.costUsd,
      }),
      ...(includeContent
        ? {
            [OI.INPUT_VALUE]: prompt,
            [OI.INPUT_MIME_TYPE]: "text/plain",
            [OI.OUTPUT_VALUE]: finalResult.output,
            [OI.OUTPUT_MIME_TYPE]: "text/plain",
          }
        : {}),
    });
    return finalResult;
  })();
}

// ── claude-code runtime ─────────────────────────────────────────────

/** A GitHub tool named in a prompt: the Claude session has none of them. */
const GITHUB_TOOL_RE = /\bgithub_[a-z][a-z_]*/;

/**
 * Why a `claude-code` phase cannot run here, or null. Checked before anything
 * is provisioned so an operator's misconfiguration fails in seconds.
 */
function claudeCodeRefusal(sandbox: Sandbox, prompt: string, phase: string | undefined): string | null {
  if (sandbox.backend !== "docker" || typeof sandbox.claudeCodePort !== "function") return CLAUDE_CODE_NEEDS_DOCKER;
  // Quoted issue or comment text is not the phase's instructions: an issue
  // that mentions `github_publish` must neither block nor enable a phase.
  if (GITHUB_TOOL_RE.test(withoutUntrustedBlocks(prompt))) {
    return `claude-code is not supported for the ${phase ?? "this"} phase yet: it needs GitHub tools`;
  }
  return null;
}

/** The prompt with every fenced untrusted block cut out (an unclosed one runs to the end). */
function withoutUntrustedBlocks(prompt: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const open = prompt.indexOf(UNTRUSTED_OPEN, at);
    if (open < 0) return out + prompt.slice(at);
    out += prompt.slice(at, open);
    const close = prompt.indexOf(UNTRUSTED_CLOSE, open);
    if (close < 0) return out;
    at = close + UNTRUSTED_CLOSE.length;
  }
}

/** The phase's agent context, for Claude's user memory; undefined when there is none. */
function claudeMemory(ctx: SandboxRunContext): string | undefined {
  try {
    return agentContextFor(ctx.config) || undefined;
  } catch (err: unknown) {
    log.warn("Could not compose the agent context for the Claude Code session", { err });
    return undefined;
  }
}

/** Where a claude-code phase's raw transcript is kept, so a later attempt can resume it. */
export function claudeTranscriptPath(stateDir: string, runKey: string, phase: string | undefined): string {
  const safe = (v: string) => v.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(stateDir, "claude-code", safe(runKey), `${safe(phase ?? "phase")}.jsonl`);
}

function claudeRunKey(ctx: SandboxRunContext): string {
  return ctx.access?.runId ?? basename(ctx.taskId);
}

/** Host-side record of the last notes commit the host published for a run. */
function claudePendingSyncPath(ctx: SandboxRunContext): string {
  return join(dirname(claudeTranscriptPath(ctx.stateDir, claudeRunKey(ctx), undefined)), "pending-sync.json");
}

/**
 * The host published a Claude phase's notes through the API, so this run's
 * checkout is now one commit behind its branch, and agentic-pi's
 * `github_publish` refuses a checkout that does not descend from the remote
 * tip. Before the next agentic-pi phase starts, move the pointer forward,
 * inside THAT phase's sandbox (which holds the GitHub credential anyway; the
 * Claude sandbox never does, and the host never runs git in a sandbox-written
 * tree). First onto the notes commit with `reset --mixed`, which leaves every
 * file as it is (the tree already holds those notes). Then, if the branch has
 * moved on since (another push after the notes), a `merge --ff-only` onto the
 * fetched tip, which updates the files those commits changed and refuses
 * rather than overwrite anything. Best effort, once: a failed sync leaves the
 * phase to recover with the steps `github_publish`'s refusal spells out.
 */
async function syncOntoClaudeNotes(sandbox: Sandbox, prov: ProvisionResult, ctx: SandboxRunContext): Promise<void> {
  if (ctx.backend !== "docker") return;
  const file = claudePendingSyncPath(ctx);
  let pending: { branch?: unknown; oid?: unknown };
  try {
    pending = JSON.parse(readFileSync(file, "utf8")) as typeof pending;
  } catch {
    return;
  }
  rmSync(file, { force: true });
  const { branch, oid } = pending;
  const token = ctx.env.GIT_TOKEN;
  if (
    typeof branch !== "string" || !/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes("..") ||
    typeof oid !== "string" || !/^[0-9a-f]{40}$/.test(oid) || !token
  ) {
    log.warn("Skipping the sync onto the Claude Code notes commit", { taskId: ctx.taskId });
    return;
  }
  // The checkout was last written by an agent, so no hook or fsmonitor it may
  // have planted runs here with the credential. What is left: git still reads
  // the repo's own config (a remote URL, a credential helper), so this is no
  // stronger than the phase's own git use, which already trusts that tree.
  const git = "git -c core.hooksPath=/dev/null -c core.fsmonitor=false";
  const command =
    `[ "$(${git} rev-parse --abbrev-ref HEAD)" = '${branch}' ] || exit 3; ` +
    `${git} fetch origin '${branch}' && ${git} merge-base --is-ancestor HEAD ${oid} && ${git} reset --mixed ${oid} >/dev/null && ` +
    `{ [ "$(${git} rev-parse FETCH_HEAD)" = '${oid}' ] || ` +
    `{ ${git} merge-base --is-ancestor ${oid} FETCH_HEAD && ${git} merge --ff-only --quiet FETCH_HEAD; }; }`;
  try {
    const r = await sandbox.runCommand(ctx.taskId, command, {
      cwd: prov.agentCwd,
      sandboxEnv: { ...gitAuthEnv(token), GIT_TERMINAL_PROMPT: "0" },
      timeoutSeconds: 120,
    });
    if (r.exitCode !== 0) log.warn("Sync onto the Claude Code notes commit failed", { taskId: ctx.taskId, exitCode: r.exitCode });
  } catch (err: unknown) {
    log.warn("Sync onto the Claude Code notes commit failed", { taskId: ctx.taskId, err: err instanceof Error ? err.message : String(err) });
  }
}

function claudeTranscriptFile(ctx: SandboxRunContext): string {
  return claudeTranscriptPath(ctx.stateDir, claudeRunKey(ctx), ctx.config.telemetry?.phaseName);
}

/** Remember that this phase's session stopped on a usage limit, to resume it. */
function markClaudeResume(ctx: SandboxRunContext, sessionId: string): void {
  try {
    writeFileSync(`${claudeTranscriptFile(ctx)}.resume.json`, JSON.stringify({ sessionId }), { mode: 0o600 });
  } catch (err: unknown) {
    log.warn("Could not record the Claude session for a resume", { err });
  }
}

/**
 * The session to resume for this phase, consumed: its id and kept transcript.
 * Without one, the old transcript is cleared so the next resume never mixes
 * two sessions' lines.
 */
function takeClaudeResume(ctx: SandboxRunContext): { sessionId: string; lines: string[] } | undefined {
  const file = claudeTranscriptFile(ctx);
  const marker = `${file}.resume.json`;
  let sessionId: unknown;
  try {
    sessionId = (JSON.parse(readFileSync(marker, "utf8")) as { sessionId?: unknown }).sessionId;
  } catch {
    sessionId = undefined;
  }
  rmSync(marker, { force: true });
  if (typeof sessionId === "string" && /^[0-9a-f-]{36}$/i.test(sessionId)) {
    try {
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      if (lines.length > 0) return { sessionId, lines };
    } catch {
      // no transcript kept: start fresh
    }
  }
  rmSync(file, { force: true });
  return undefined;
}

function claudeTranscriptKeeper(ctx: SandboxRunContext): (line: string) => void {
  const file = claudeTranscriptFile(ctx);
  let ready = false;
  return (line) => {
    try {
      if (!ready) {
        mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
        ready = true;
      }
      appendFileSync(file, line + "\n", { mode: 0o600 });
      chmodSync(file, 0o600);
    } catch (err: unknown) {
      log.warn("Could not keep the Claude transcript line", { err });
    }
  };
}

type ClaudeStop = "usage_limit" | Extract<ClaudeCodeOutcome, { kind: "failed" }>["reason"];

const CLAUDE_FAILURE: Record<ClaudeStop, { stopReason: string; error: (o: ClaudeCodeOutcome, tokenEnv: string) => string }> = {
  usage_limit: {
    stopReason: "usage_limit",
    error: (o) => {
      const at = o.kind === "usage_limit" ? o.resetsAt : null;
      return at ? `Claude usage limit reached; the window resets at ${at}` : "Claude usage limit reached; reset time unknown";
    },
  },
  not_ready: { stopReason: "error_sandbox", error: () => "Claude Code did not reach its input prompt in time" },
  stalled: { stopReason: "error_stalled", error: () => "Claude Code session stalled: its transcript stopped growing" },
  timeout: { stopReason: "error_timeout", error: () => "Claude Code session hit the phase timeout" },
  auth_failed: {
    stopReason: "error_auth",
    error: (_o, tokenEnv) => `Claude Code sign-in failed or expired: run \`claude setup-token\` and replace ${tokenEnv}`,
  },
  exited: { stopReason: "error_sandbox", error: () => "Claude Code session ended before finishing its turn" },
};

/** The joined text blocks of an assistant `message_end`, else "". */
function assistantText(e: SandboxEvent): string {
  if (e.type !== "message_end") return "";
  const m = e.message as { role?: string; content?: Array<{ type?: string; text?: unknown }> } | undefined;
  if (m?.role !== "assistant" || !Array.isArray(m.content)) return "";
  return m.content.map((c) => (c.type === "text" && typeof c.text === "string" ? c.text : "")).join("");
}

/**
 * Check what this phase would hand on for the token: its final answer, and
 * every file in the workspace. Files that hold it are redacted from inside the
 * sandbox. A walk the file cap cut short, or that met an unreadable entry, fails closed. Returns the phase's
 * error message, or null when clean.
 */
async function claudeCodeLeaks(
  token: string,
  finalAnswer: string,
  prov: ProvisionResult,
  port: ClaudeCodeExecPort,
): Promise<string | null> {
  if (!token) return null;
  if (findTokenLeak(token, [{ name: "final answer", text: finalAnswer }])) {
    return "The Claude Code phase's output contained the Claude token (in the final answer); nothing was published";
  }
  const { hits, incomplete } = await scanTreeForToken(prov.hostWorkspaceDir, token);
  if (hits.length > 0) {
    const rel = relative(prov.hostWorkspaceDir, prov.hostAgentCwd).split("\\").join("/");
    const root = !rel ? prov.agentCwd : prov.agentCwd.endsWith(`/${rel}`) ? prov.agentCwd.slice(0, -rel.length - 1) : null;
    if (root) await redactInSandbox(port, root, hits);
    else log.warn("Could not map the workspace into the sandbox to redact it");
    const where = hits.slice(0, 5).join(", ") + (hits.length > 5 ? ` and ${hits.length - 5} more` : "");
    return `The Claude Code phase's output contained the Claude token (in ${where}); it was redacted and nothing was published`;
  }
  if (incomplete) {
    return "The Claude Code phase's workspace could not be fully checked for the Claude token (too large, or a file or directory the harness could not read); nothing was published";
  }
  return null;
}

/**
 * Repo mode: commit the phase's `.lastlight/` notes to the run's branch from
 * the host, since the Claude session had no way to. Returns an error message,
 * or null when published (or when there is nothing to do).
 */
async function publishClaudeNotesFor(
  ctx: SandboxRunContext,
  prov: ProvisionResult,
  claudeToken: string,
): Promise<{ stopReason: string; error: string } | null> {
  if (ctx.config.buildAssets === "server") return null;
  const access = ctx.access;
  const branch = access?.prePopulateBranch;
  const notesDir = ctx.config.notesDir;
  // Only the run's own branch (the one stored on its row at creation), and only
  // a branch Last Light made itself (`lastlight/…`). A PR run's stored branch is
  // the PR's head, which can be anyone's branch: notes never go there. A fork
  // PR (its head fetched by `headFetchRef`) is refused outright, whatever its
  // branch is called: a fork can name its branch `lastlight/…` too. A same-repo
  // branch of that name needs push access to the repo already.
  const noTarget = !access || !branch || !ctx.hostGitToken
    ? "this run has no branch or GitHub token to publish them with"
    : access.headFetchRef || !access.runBranch || access.runBranch !== branch || !branch.startsWith("lastlight/")
      ? `${branch} is not a branch this run made`
      : null;
  if (noTarget) {
    // Nothing to publish is not an error: a phase on a PR (a fork's included)
    // that wrote no notes carries on. A refused note is a lost handoff and
    // fails the phase, and so do notes with nowhere to go.
    const { files, refused } = await readNotesDir(prov.hostAgentCwd, { dir: notesDir });
    if (refused.length > 0) {
      const err = new NotesRefusedError(refused.map((r) => `${r.path} (${r.reason})`));
      return { stopReason: "error_publish", error: `Publishing the Claude Code phase's notes failed: ${err.message}` };
    }
    return files.length === 0
      ? null
      : { stopReason: "error_publish", error: `The Claude Code phase wrote notes but ${noTarget}` };
  }
  if (!access || !branch || !ctx.hostGitToken) return null; // narrowed by noTarget above
  const token = ctx.hostGitToken;
  const client = new GitHubClient({ getToken: async () => token, expiresAt: null, canRefresh: false });
  try {
    const out = await publishClaudeNotes({
      gh: {
        getBranchTip: (o, r, b) => client.getBranchTip(o, r, b),
        getDefaultBranch: async (o, r) => (await client.getRepository(o, r)).default_branch,
        createBranchAt: (o, r, b, sha) => client.createBranchAt(o, r, b, sha),
        publishSignedCommit: (c) => client.publishSignedCommit({ ...c, additions: c.additions.map((a) => ({ ...a, status: "M" as const })) }),
      },
      owner: access.owner,
      repo: access.repo,
      branch,
      workspace: prov.hostAgentCwd,
      notesDir,
      message: `docs(lastlight): ${ctx.config.telemetry?.phaseName ?? "phase"} notes`,
      holdsSecret: (b) => !!claudeToken && findTokenLeak(claudeToken, [{ name: "note", text: b.toString("latin1") }]) !== null,
    });
    if (out.published && out.oid) recordPendingSync(ctx, branch, out.oid);
    return null;
  } catch (err: unknown) {
    if (err instanceof NotesSecretError) {
      return {
        stopReason: "error_secret_leak",
        error: `The Claude Code phase's notes contained the Claude token (in ${err.path}); nothing was published`,
      };
    }
    return {
      stopReason: "error_publish",
      error: `Publishing the Claude Code phase's notes failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Remember the notes commit for the run's next agentic-pi phase. The notes are
 * already published, so a failure here only costs that phase the fast-forward.
 */
function recordPendingSync(ctx: SandboxRunContext, branch: string, oid: string): void {
  try {
    const file = claudePendingSyncPath(ctx);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ branch, oid }), { mode: 0o600 });
  } catch (err: unknown) {
    log.warn("Could not record the Claude Code notes commit for the next phase", { err });
  }
}

async function claudeCodeStop(
  stopReason: string,
  error: string,
  sessionId: string,
  shim: AgenticShim,
  startTime: number,
  ctx: SandboxRunContext,
  model: string,
): Promise<ExecutionResult> {
  const durationMs = Date.now() - startTime;
  recordExecutionMetrics("agent", {
    "sandbox.backend": ctx.backend,
    model,
    success: false,
    stop_reason: stopReason,
    durationMs,
    "workflow.name": ctx.config.telemetry?.workflowName,
    "phase.name": ctx.config.telemetry?.phaseName,
  });
  await shim.finalizeWithFallback(emptyResult(stopReason, durationMs), sessionId, error).catch(() => null);
  return { success: false, output: "", turns: 0, error, durationMs, sessionId, stopReason };
}

async function claudeCodeFailure(
  outcome: Exclude<ClaudeCodeOutcome, { kind: "done" }>,
  shim: AgenticShim,
  startTime: number,
  ctx: SandboxRunContext,
  model: string,
): Promise<ExecutionResult> {
  const key = outcome.kind === "failed" ? outcome.reason : outcome.kind;
  const spec = CLAUDE_FAILURE[key];
  const tokenEnv = (getRuntimeConfig()?.claudeCode ?? CLAUDE_CODE_DEFAULTS).tokenEnv;
  const error = spec.error(outcome, tokenEnv);
  const durationMs = Date.now() - startTime;
  recordExecutionMetrics("agent", {
    "sandbox.backend": ctx.backend,
    model,
    success: false,
    stop_reason: spec.stopReason,
    durationMs,
    "workflow.name": ctx.config.telemetry?.workflowName,
    "phase.name": ctx.config.telemetry?.phaseName,
  });
  const sessionId =
    (await shim
      .finalizeWithFallback(emptyResult(spec.stopReason, durationMs), outcome.sessionId ?? `exec-${basename(ctx.taskId)}`, error)
      .catch(() => null)) ??
    outcome.sessionId;
  return {
    success: false,
    output: "",
    turns: 0,
    error,
    durationMs,
    sessionId: sessionId ?? undefined,
    stopReason: spec.stopReason,
    ...(outcome.kind === "usage_limit" && outcome.resetsAt ? { retryAfter: outcome.resetsAt } : {}),
  };
}

/**
 * Deliver `AGENTS.md` and bracket the server-mode build-asset stage/harvest
 * around `fn` — the two per-WORKSPACE steps {@link runAgentIn} deliberately
 * leaves out. Both wrappers ({@link runSandboxedAgent}, {@link withSandboxSession})
 * go through here so a fan-out cannot accidentally do either N times.
 *
 * The harvest is a `finally` rather than a call on each exit path: the extracted
 * code harvested once on the error path and once on the success path, which is
 * what a `finally` is.
 */
async function withWorkspaceArtifacts<T>(
  sandbox: Sandbox,
  prov: ProvisionResult,
  ctx: SandboxRunContext,
  fn: () => Promise<T>,
): Promise<T> {
  // AGENTS.md — composed once, delivered the way this backend needs it
  // (workspace write, or the k8s adapter's own init-fetch channel).
  deliverAgentContext(sandbox, ctx, prov);
  const artifacts = serverArtifacts(
    ctx.config,
    hostRepoDirFor(prov, ctx.prePopulate, ctx.config.buildAssetsRelocated === true),
  );
  stageArtifactsIn(artifacts);
  try {
    return await fn();
  } finally {
    harvestArtifactsOut(artifacts);
  }
}

/**
 * Persist the server-mode build assets a command phase writes, so the next agent
 * phase's stage-in doesn't replace them with older stored copies. Nothing is
 * staged in here: that could overwrite what an earlier command phase wrote.
 */
async function withCommandArtifacts<T>(
  prov: ProvisionResult,
  ctx: SandboxRunContext,
  fn: () => Promise<T>,
): Promise<T> {
  const artifacts = serverArtifacts(
    ctx.config,
    hostRepoDirFor(prov, ctx.prePopulate, ctx.config.buildAssetsRelocated === true),
  );
  const before = snapshotArtifacts(artifacts);
  try {
    return await fn();
  } finally {
    harvestChangedArtifactsOut(artifacts, before);
  }
}

/**
 * A k8s ResourceQuota rejection during PROVISIONING (pod-create) throws OUTSIDE
 * the in-callback runAgent catch — `withSandbox` provisions before it runs `fn`.
 * Surface it as an `error_quota` RESULT (not a throw) so the durable kernel
 * parks the run for capacity, instead of the run terminal-failing red. Every
 * other provision failure propagates unchanged (withSandbox already disposed).
 */
function quotaAsResult(startTime: number) {
  return (err: unknown): ExecutionResult => {
    // Aborted after the executor's own check but before provisioning
    // (`withSandbox` refuses to provision): the same result as any abort.
    if (err instanceof SandboxAbortedError) {
      return { success: false, output: "", turns: 0, error: err.message, durationMs: Date.now() - startTime, stopReason: "aborted" };
    }
    if (err instanceof QuotaExceededError) {
      return {
        success: false,
        output: "",
        turns: 0,
        error: err.message,
        durationMs: Date.now() - startTime,
        stopReason: "error_quota",
      };
    }
    throw err;
  };
}

/**
 * Run one agent turn through any backend. Replaces `executeDocker` /
 * `executeSmol` / `executeInProcess` — the three slightly-different fallback
 * paths are converged into the single catch in {@link runAgentIn}.
 */
export async function runSandboxedAgent(
  prompt: string,
  ctx: SandboxRunContext,
  span?: Span,
): Promise<ExecutionResult> {
  // Taken before provisioning, so a single-turn phase's recorded duration keeps
  // including its own provision — see {@link AgentTurnOpts.startTime}.
  const startTime = Date.now();
  return withSandbox(ctx, async (sandbox, prov) =>
    withSandboxUsage(
      sandbox,
      await withWorkspaceArtifacts(sandbox, prov, ctx, () =>
        runAgentIn(sandbox, prov, prompt, ctx, { span, startTime }),
      ),
    ),
  ).catch(quotaAsResult(startTime));
}

/**
 * Read the sandbox's cgroup usage before {@link withSandbox} disposes it. Never
 * throws: a failed read leaves the fields absent ("not measured"), and the
 * phase's own outcome stands.
 */
export async function readSandboxUsage(sandbox: Sandbox): Promise<ResourceUsage | undefined> {
  try {
    return await sandbox.usage?.();
  } catch (err) {
    log.warn("sandbox usage read failed", { backend: sandbox.backend, err });
    return undefined;
  }
}

/** Fold a single-phase sandbox's usage into that phase's result. */
async function withSandboxUsage(sandbox: Sandbox, result: ExecutionResult): Promise<ExecutionResult> {
  const usage = await readSandboxUsage(sandbox);
  return usage ? { ...result, ...usage } : result;
}

// ── Deterministic command path (type: bash / type: script) ───────────

/** What a command phase runs. */
// CommandSpec's canonical home is now the workflow engine's vocabulary
// (`workflow-engine/core/types.ts`); re-export it so existing importers of
// `./executors/orchestrator.js` (and the `agent-executor.js` chain) resolve
// unchanged.
export type { CommandSpec } from "lastlight-workflow-engine";
import type { CommandSpec, ShellFileSpec } from "lastlight-workflow-engine";

const SCRIPT_EXT: Record<"js" | "ts" | "python", string> = { js: "mjs", ts: "mts", python: "py" };

/**
 * Where a `type: script` source file is staged. A workspace-root sibling of the
 * skill bundle, keyed per phase (`<root>/<phase>/script.<ext>`) — so it sits
 * beside the skills and is never written inside any checked-out repo's git tree.
 */
const SCRIPT_BUNDLE_ROOT = ".lastlight-scripts";

/**
 * Clear and re-make `<workspace>/<dir>/inputs` for a script step: a reused
 * per-PR workspace must not hand this run the last one's inputs. Every
 * component is the harness's, so a link or file at one is replaced, never
 * followed, and the clear never leaves the workspace.
 */
function stageScriptDir(workspace: string, dir: string): void {
  ensureAgentDir(workspace, SCRIPT_BUNDLE_ROOT, { replace: true });
  removeAgentPath(workspace, dir);
  ensureAgentDir(workspace, `${dir}/inputs`, { replace: true });
}

/** Build the shell invocation + on-disk filename for a script spec. */
function scriptInvocation(spec: Extract<CommandSpec, { kind: "script" }>): {
  fileName: string;
  run: (path: string) => string;
} {
  const fileName = `script.${SCRIPT_EXT[spec.runtime]}`;
  const run = (path: string): string => {
    switch (spec.runtime) {
      case "js":
        return `node ${path}`;
      case "ts":
        return `node --experimental-strip-types ${path}`;
      case "python":
        return `uv run ${path}`;
    }
  };
  return { fileName, run };
}

/** An env var name a script file may take as a parameter or input path. */
const SCRIPT_ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Stage a durable step's script file ({@link ShellFileSpec}) and build its
 * invocation. The script and its input files go under
 * `.lastlight-scripts/<step>/` (cleared first: a reused per-PR workspace must
 * not hand this run the last one's inputs), each input's path is set as its
 * env var, and the script runs as `sh <path>`, which is what `sh -c` gave the
 * inline commands it replaced. On kubernetes, which has no host-shared
 * workspace to stage into, the script text itself is the `sh -c` body (its
 * env still per command); a script that needs input files fails there.
 */
function stageShellFile(
  spec: ShellFileSpec,
  sandbox: Sandbox,
  prov: ProvisionResult,
  backend: string,
): { command: string; env: Record<string, string>; display: string; toolInput: Record<string, unknown> } {
  if (!/^[A-Za-z0-9._-]+$/.test(spec.name)) throw new Error(`Refusing script staging key "${spec.name}"`);
  const env = { ...(spec.env ?? {}) };
  const inputs = spec.inputs ?? {};
  for (const k of [...Object.keys(env), ...Object.keys(inputs)]) {
    if (!SCRIPT_ENV_NAME.test(k)) throw new Error(`Refusing script env name "${k}" — must be UPPER_SNAKE`);
  }
  const names = [...Object.keys(env), ...Object.keys(inputs)].sort();
  const toolInput = (command: string) => ({ command, script: spec.path, env: names });
  const note = `# script ${spec.path}${names.length ? `; env: ${names.join(", ")}` : ""}`;
  if (backend === "kubernetes") {
    if (Object.keys(inputs).length > 0) {
      throw new Error(
        `script ${spec.path} needs input files, which the kubernetes backend cannot stage (no host-shared workspace); ` +
          "run this workflow on the docker/gondolin backend",
      );
    }
    return { command: spec.source, env, display: `$ sh -c <${spec.path}>\n${note}`, toolInput: toolInput(`sh -c <${spec.path}>`) };
  }
  const dir = `${SCRIPT_BUNDLE_ROOT}/${spec.name}`;
  const file = basename(spec.path);
  // The workspace is agent-writable (and reused per PR): `.lastlight-scripts`
  // and `<name>` are the harness's, so whatever sits at either is replaced,
  // never followed, and every file is written by replace-by-rename.
  stageScriptDir(prov.hostWorkspaceDir, dir);
  writeAgentFile(prov.hostWorkspaceDir, `${dir}/${file}`, spec.source);
  for (const [k, content] of Object.entries(inputs)) {
    writeAgentFile(prov.hostWorkspaceDir, `${dir}/inputs/${k}`, content);
    env[k] = sandbox.sandboxPathFor(`${dir}/inputs/${k}`);
  }
  const command = `sh ${sandbox.sandboxPathFor(`${dir}/${file}`)}`;
  return { command, env, display: `$ ${command}\n${note}`, toolInput: toolInput(command) };
}

/** Options for {@link runSandboxedCommand}. */
export interface CommandRunOpts {
  /** Per-step timeout in seconds. Absent ⇒ `sandbox.commandTimeoutSeconds` from config. */
  timeoutSeconds?: number;
  /** Extra env forwarded into the command (e.g. upstream phase outputs). */
  sandboxEnv?: Record<string, string>;
  /** Mirror output to a session jsonl (default true; false for internal checks). */
  writeSession?: boolean;
}

/**
 * Execute a deterministic command/script in the same workspace an agent phase
 * would use — no LLM. Replaces the three-way fork that lived in
 * `executeCommand`. Writes a session jsonl so the output is visible in the
 * dashboard + CLI.
 */
export async function runSandboxedCommand(
  spec: CommandSpec,
  ctx: SandboxRunContext,
  cmdOpts: CommandRunOpts,
): Promise<ExecutionResult> {
  // A type:script phase stages the script bytes into the sandbox by writing them
  // to `prov.hostWorkspaceDir` — correct for every host-shared backend
  // (docker/smol/none), where that dir is bind-mounted into the guest. The k8s
  // backend has no host-shared workspace (skills + AGENTS.md reach the pod over
  // HTTP init-fetch channels instead), and nothing stages the script into the
  // pod, so the write would land on the harness FS and the pod would hit a
  // confusing `No such file or directory`. Fail fast with an actionable message.
  // type:bash is unaffected — it runs the command directly, staging no file.
  if (ctx.backend === "kubernetes" && spec.kind === "script") {
    throw new Error(
      "type:script phases are not yet supported on the kubernetes backend " +
        "(no host-shared workspace to stage the script into the pod); use a " +
        "type:bash phase, or run this workflow on the docker/gondolin backend",
    );
  }

  const startTime = Date.now();
  try {
    return await withSandbox(ctx, async (sandbox, prov) =>
      withSandboxUsage(
        sandbox,
        await withCommandArtifacts(prov, ctx, () => runCommandIn(sandbox, prov, spec, ctx, cmdOpts)),
      ),
    );
  } catch (err: unknown) {
    // A k8s ResourceQuota rejection on a bash/script phase is backpressure too:
    // surface it as an error_quota RESULT so the kernel parks the run (spec/09-sandbox.md (Concurrency)).
    // Every other throw propagates exactly as before (the engine records it as a
    // failed phase) — we do NOT swallow real command failures.
    return quotaAsResult(startTime)(err);
  }
}

/**
 * Run ONE deterministic command inside an ALREADY-PROVISIONED sandbox — the
 * command-side twin of {@link runAgentIn}, extracted from
 * {@link runSandboxedCommand}'s `withSandbox` callback for the same reason: a
 * `type: fanout` phase runs its branches' `until_bash` gates in the workspace it
 * already holds rather than provisioning six more.
 */
export async function runCommandIn(
  sandbox: Sandbox,
  prov: ProvisionResult,
  spec: CommandSpec,
  ctx: SandboxRunContext,
  cmdOpts: CommandRunOpts,
): Promise<ExecutionResult> {
  const { config } = ctx;
  const model = config.model || DEFAULT_MODEL;
  const sessionsDir = resolveSessionsDir(config);
  const timeoutSeconds = cmdOpts.timeoutSeconds ?? getSandboxTimeouts().commandTimeoutSeconds;
  const startTime = Date.now();
  let displayPrompt =
    spec.kind === "bash"
      ? `$ ${spec.command}`
      : spec.kind === "script"
        ? `${spec.runtime} script: ${spec.name}\n\n${spec.script}`
        : "";

  return await (async () => {
    {
      // Per-phase script-bundle dir, a workspace-root sibling of the skill bundle.
      const scriptDir = spec.kind === "script" ? `${SCRIPT_BUNDLE_ROOT}/${spec.name}` : SCRIPT_BUNDLE_ROOT;

      let command: string;
      let toolInput: Record<string, unknown>;
      let scriptEnv: Record<string, string> = {};
      if (spec.kind === "bash") {
        command = spec.command;
        toolInput = { command: spec.command };
      } else if (spec.kind === "file") {
        const staged = stageShellFile(spec, sandbox, prov, ctx.backend);
        command = staged.command;
        toolInput = staged.toolInput;
        scriptEnv = staged.env;
        displayPrompt = staged.display;
      } else {
        const { fileName, run } = scriptInvocation(spec);
        ensureAgentDir(prov.hostWorkspaceDir, SCRIPT_BUNDLE_ROOT, { replace: true });
        ensureAgentDir(prov.hostWorkspaceDir, scriptDir, { replace: true });
        writeAgentFile(prov.hostWorkspaceDir, `${scriptDir}/${fileName}`, spec.script);
        command = run(sandbox.sandboxPathFor(`${scriptDir}/${fileName}`));
        toolInput = { command, runtime: spec.runtime };
      }

      // Git identity + auth, same as the agent path (runSandboxedAgent) — so a
      // commit made by a deterministic bash/script phase (e.g. a status-doc commit)
      // is authored as the configured botLogin, not left identity-less. The
      // caller's sandboxEnv (upstream phase outputs) wins on key collision.
      //
      // Also forward the GitHub API base-url override (evals fake): the agent path
      // threads `githubApiBaseUrl` too, so a GitHub-mutating script (e.g.
      // pr-review's post-review step) hits the fake in evals. Prod-inert —
      // `githubApiBaseUrl` is undefined outside the eval harness.
      const sandboxEnv = {
        ...agentGitIdentityEnv(getRuntimeConfig()?.botLogin ?? `${getBotName()}[bot]`, ctx.env.GIT_TOKEN),
        ...(cmdOpts.sandboxEnv ?? {}),
        ...scriptEnv,
        ...(config.githubApiBaseUrl ? { GITHUB_API_URL: config.githubApiBaseUrl } : {}),
      };
      const rawRes = await sandbox.runCommand(ctx.taskId, command, {
        cwd: prov.agentCwd,
        sandboxEnv,
        timeoutSeconds,
        signal: ctx.signal,
      });
      // Masked before the transcript, the result and any downstream phase that
      // reads this output see it.
      const res = { ...rawRes, stdout: redactSecrets(rawRes.stdout), stderr: redactSecrets(rawRes.stderr) };
      const durationMs = Date.now() - startTime;
      const projectSlug = projectSlugForCwd(prov.agentCwd);
      const sessionId =
        cmdOpts.writeSession === false
          ? null
          : await writeCommandSession({
              sessionsDir,
              projectSlug,
              model,
              phase: config.telemetry?.phaseName,
              displayPrompt,
              toolName: "bash",
              toolInput,
              stdout: res.stdout,
              stderr: res.stderr,
              exitCode: res.exitCode,
              durationMs,
            });
      if (sessionId && ctx.onSessionId) ctx.onSessionId(sessionId, transcriptRelativePath(projectSlug, sessionId));
      return buildCommandResult(res, durationMs, sessionId);
    }
  })();
}

// ── The multi-turn bracket (`type: fanout`) ──────────────────────────

/**
 * One provisioned workspace, many turns. Handed to the callback of
 * {@link withSandboxSession}.
 *
 * `config` is per-CALL rather than per-session because that is exactly what
 * varies across the branches of a fan-out: the skill bundle key
 * (`telemetry.phaseName`), the resolved `skillPaths`, and optionally the model /
 * reasoning effort. Everything genuinely per-workspace — backend, taskId,
 * minted GitHub credential, egress policy, pre-clone — is fixed when the session
 * opens and cannot be varied per turn.
 */
export interface SandboxSession {
  /**
   * The agent's working directory, addressed from the HARNESS process — the
   * host end of {@link ProvisionResult.agentCwd}.
   *
   * Exposed because a fan-out branch may need the harness to read a file a
   * deterministic phase wrote into the checkout (`FanoutBranch.context_file`),
   * and the harness must resolve it against exactly the base that phase's shell
   * ran in. `hostWorkspaceDir` is one level too high whenever the workflow
   * pre-clones — which is the whole class of bug this exists to close.
   *
   * On `kubernetes` this is an in-pod path: a read fails, and the caller must
   * degrade rather than read the failure as "the file is not there".
   */
  readonly hostAgentCwd: string;
  runAgent(
    prompt: string,
    config: ExecutorConfig,
    opts?: {
      onSessionId?: (id: string, transcriptPath?: string) => void;
      span?: Span;
      signal?: AbortSignal;
      /** This turn's own budget (a durable step's `timeoutSeconds`); absent ⇒ the session's. */
      timeoutSeconds?: number;
    },
  ): Promise<ExecutionResult>;
  runCommand(
    spec: CommandSpec,
    config: ExecutorConfig,
    opts?: CommandRunOpts & { onSessionId?: (id: string, transcriptPath?: string) => void; signal?: AbortSignal },
  ): Promise<ExecutionResult>;
  /**
   * The shared sandbox's cumulative CPU / memory so far. On docker every turn
   * is a `docker exec` into ONE container, so this is the session's total and
   * belongs to no single turn. Undefined when the backend can't measure it.
   */
  usage(): Promise<ResourceUsage | undefined>;
}

/**
 * Provision ONE sandbox and hand the caller a {@link SandboxSession} that can
 * run any number of agent turns and commands in it — concurrently if it wants.
 *
 * This is the whole mechanism behind `type: fanout`, and the reason the fan-out
 * dodges the blocker list in `docs/plans/deterministic-pr-levers.md` §WP5:
 * every one of B1 / D1 / D2 / D3 / D7 exists because each PHASE provisions its
 * own sandbox against a shared workspace. Here there is exactly one provision,
 * one `AGENTS.md` write, one artifact stage/harvest and one dispose, no matter
 * how many turns run inside.
 *
 * **Concurrency is the caller's to bound.** This bracket imposes none: the
 * handler clamps per backend before it ever gets here (`none`/`docker` fan out;
 * `gondolin` boots a QEMU micro-VM per session and is pinned to 1).
 */
export async function withSandboxSession<T>(
  ctx: SandboxRunContext,
  fn: (session: SandboxSession) => Promise<T>,
): Promise<T> {
  return withSandbox(ctx, (sandbox, prov) =>
    withWorkspaceArtifacts(sandbox, prov, ctx, () => {
      const session: SandboxSession = {
        hostAgentCwd: prov.hostAgentCwd,
        runAgent: (prompt, config, opts) =>
          runAgentIn(
            sandbox,
            prov,
            prompt,
            {
              ...ctx,
              config,
              onSessionId: opts?.onSessionId ?? ctx.onSessionId,
              signal: opts?.signal ?? ctx.signal,
              agentTimeoutSeconds: opts?.timeoutSeconds ?? ctx.agentTimeoutSeconds,
            },
            { span: opts?.span, shared: true },
          ),
        runCommand: (spec, config, opts) =>
          runCommandIn(
            sandbox,
            prov,
            spec,
            { ...ctx, config, onSessionId: opts?.onSessionId ?? ctx.onSessionId, signal: opts?.signal ?? ctx.signal },
            {
              timeoutSeconds: opts?.timeoutSeconds,
              sandboxEnv: opts?.sandboxEnv,
              writeSession: opts?.writeSession,
            },
          ),
        usage: () => readSandboxUsage(sandbox),
      };
      return fn(session);
    }),
  );
}

/**
 * Mirror a finished command into a session jsonl via the shim. Synthesizes a
 * minimal agentic-pi event stream: session → assistant(tool_use bash) →
 * user(tool_result) → assistant(text summary) → result. Returns the session id
 * the shim wrote under (so the executions row can link to it).
 */
async function writeCommandSession(opts: {
  sessionsDir: string;
  projectSlug: string;
  model?: string;
  /** Owning phase label — see {@link AgenticShimOptions.phase}. */
  phase?: string;
  displayPrompt: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
}): Promise<string | null> {
  const shim = new AgenticShim({
    homeDir: opts.sessionsDir,
    projectSlug: opts.projectSlug,
    model: opts.model,
    initialPrompt: opts.displayPrompt,
    phase: opts.phase,
  });
  const sessionId = randomUUID();
  const ts = Date.now();
  const toolCallId = `cmd_${randomUUID().slice(0, 8)}`;
  const feed = (record: Record<string, unknown>): void =>
    shim.feed(record as unknown as Parameters<typeof shim.feed>[0]);

  feed({ type: "session", id: sessionId, timestamp: ts });
  feed({
    type: "message_end",
    sessionId,
    timestamp: ts,
    message: { role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: opts.toolName, arguments: opts.toolInput }] },
  });
  const combined = opts.stderr
    ? `${opts.stdout}${opts.stdout && !opts.stdout.endsWith("\n") ? "\n" : ""}${opts.stderr}`
    : opts.stdout;
  feed({
    type: "tool_execution_end",
    sessionId,
    timestamp: ts,
    toolCallId,
    result: combined || `(no output, exit ${opts.exitCode})`,
    isError: opts.exitCode !== 0,
  });
  const summary = opts.exitCode === 0 ? "Command succeeded (exit 0)." : `Command failed (exit ${opts.exitCode}).`;
  feed({
    type: "message_end",
    sessionId,
    timestamp: ts,
    message: { role: "assistant", content: [{ type: "text", text: summary }] },
  });

  shim.finalize({
    finalText: summary,
    turns: 1,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    stopReason: opts.exitCode === 0 ? "success" : "error_bash",
    durationMs: opts.durationMs,
  });
  await shim.flush();
  return shim.isInitialized ? sessionId : null;
}

/** Map a raw command result onto the ExecutionResult contract (turns 0, no cost). */
function buildCommandResult(
  res: { exitCode: number; stdout: string; stderr: string; timedOut: boolean },
  durationMs: number,
  sessionId: string | null,
): ExecutionResult {
  const success = res.exitCode === 0;
  const combined = res.stderr
    ? `${res.stdout}${res.stdout && !res.stdout.endsWith("\n") ? "\n" : ""}${res.stderr}`
    : res.stdout;
  // Strip the trailing newline so the value substitutes cleanly into a
  // downstream command / `{{phaseOutputs.<name>}}` and can be forwarded as an
  // `LL_OUT_<PHASE>` env var. The raw stdout/stderr is preserved in the jsonl.
  const output = combined.replace(/\n+$/, "");
  return {
    success,
    output,
    turns: 0,
    durationMs,
    sessionId: sessionId ?? undefined,
    error: success
      ? undefined
      : res.timedOut
        ? `command timed out after ${Math.round(durationMs / 1000)}s`
        : `command exited ${res.exitCode}`,
    stopReason: success ? "success" : res.timedOut ? "error_timeout" : "error_bash",
  };
}

/**
 * `err` as safe to export: `msg` is its already-redacted message. Returns `err`
 * itself when neither the message nor the stack held a registered secret.
 */
function redactedError(err: unknown, msg: string): unknown {
  if (!(err instanceof Error)) return err;
  const stack = err.stack ?? "";
  if (msg === err.message && !containsSecret(stack)) return err;
  const safe = new Error(msg);
  safe.name = err.name;
  safe.stack = redactSecrets(stack);
  return safe;
}
