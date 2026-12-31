import { join, relative } from "path";
import { mkdtempSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { spawn } from "child_process";
import type { run as agenticRunType, RunResult, ThinkingLevel } from "agentic-pi";
import type { CommandPolicy } from "lastlight-workflow-engine";
import type { OtelConfig, SandboxBackend } from "../config/config.js";
import type { ServiceSet } from "lastlight-shared/sandbox-services";
import { resolveKubernetesConfig } from "../config/config.js";
import { createTaskSandbox, setupTaskWorktree, prePopulateWorkspace } from "./index.js";
import { sandboxRoot } from "./reap.js";
import { removeAgentTree } from "./agent-fs.js";
import { workspaceStateDir } from "./workspace-state.js";
import { isHostBuiltProfileImage, localImageExists } from "./images.js";
import { GITHUB_EXTRAHEADER_KEY, githubExtraheaderValue } from "./git-http-auth.js";
import type { DockerSandbox as DockerDriver } from "./docker.js";
import { SmolSandbox as SmolDriver, smolAvailable, SMOL_WORKSPACE_DIR } from "./smol.js";
import { ALLOW_ALL_SENTINEL, gondolinHostPatterns } from "./egress-allowlist.js";
import { getDockerSandboxOtelEnv, getOtelEnvForSandbox } from "../telemetry/index.js";
import { sandboxEgressMode } from "./sandbox-networks.js";
import { KubernetesSandbox } from "./k8s/kubernetes-sandbox.js";
import type { ResourceUsage } from "./resource-usage.js";
import type { GitAccessProfile } from "../engine/github/profiles.js";
import { logger } from "../logging/logger.js";
import type { PiRunConfig } from "lastlight-shared/pi-config";
import {
  DOCKER_WORKSPACE_DIR,
  SKILL_BUNDLE_ROOT,
  stagePiExtensionBundle,
  stageSkillBundle,
  excludeFromGit,
  githubAuthEnvFrom,
} from "../engine/executors/shared.js";
import { ABORTED_EXIT_CODE, SandboxAbortedError, whenAborted } from "./abort.js";

/**
 * The **Sandbox port** — the single named interface every isolation backend
 * (`docker`, `smol`, `gondolin`, `none`) implements. Before this seam existed,
 * the orchestration around the four backends was copy-pasted twin-for-twin
 * (`executeDocker` / `executeSmol` / `executeInProcess`). Now the orchestrator
 * (`src/engine/executors/orchestrator.ts`) is written once and drives any
 * adapter through these methods.
 *
 * See `CONTEXT.md` → "Sandbox execution" for the pinned vocabulary; in short:
 *   - **Sandbox** (this interface) is the *port*.
 *   - **adapters** are the concrete backends below (`DockerSandbox`,
 *     `SmolSandbox`, `InProcessSandbox`, `FakeSandbox`). Each owns its
 *     isolation mechanism + egress enforcement; none of that surfaces here.
 *   - the **orchestrator** is the deep module that brackets a run.
 *
 * A Sandbox instance is created per task (the factory carries `taskId`), so the
 * `taskId` argument on `runAgent` / `runCommand` is threaded purely for the
 * underlying driver APIs.
 */
export interface Sandbox {
  /** Which backend this adapter is — used only for telemetry tagging. */
  readonly backend: SandboxBackend;
  /**
   * Provision the workspace and any isolation primitive (container / VM /
   * worktree). **Owns provisioning** — each adapter orders its own
   * clone-vs-boot internally (docker pre-clones then mounts; smol boots then
   * probes the share then clones; in-process just sets up the worktree) and
   * returns the two paths the orchestrator needs.
   */
  provision(prePopulate?: PrePopulateSpec): Promise<ProvisionResult>;
  /**
   * Stage this phase's skill bundle into the workspace and return the skill
   * dirs to hand the agent (already mapped to sandbox-visible paths). The
   * mode (symlink vs copy), root (workspace vs cwd), and any post-stage git
   * exclusion are adapter-local. Returns undefined when the phase has none.
   */
  stageSkills(phaseKey: string, skillPaths: string[] | undefined): string[] | undefined;
  /**
   * Stage this turn's pi extensions (host paths of the overlay's
   * `pi/extensions/` entries) and return the paths agentic-pi loads them
   * from: the container backends copy them into `.lastlight-pi/<stepKey>/`
   * in the workspace; the in-process backends return the overlay's own paths
   * (pi loads them in the harness process, never from the checkout). Returns
   * undefined when there are none. kubernetes throws for any (the boot already
   * refuses extensions there).
   */
  stagePiExtensions(stepKey: string, hostPaths: string[] | undefined): string[] | undefined;
  /**
   * Map a workspace-relative path (written to `hostWorkspaceDir`) to the
   * absolute path the sandboxed process sees. Used for staged `type: script`
   * source files. docker/smol prefix the in-sandbox workspace root; in-process
   * returns the host path verbatim.
   */
  sandboxPathFor(relPath: string): string;
  /**
   * Run one agent turn. Emits **parsed** event records to `onEvent` — the
   * `startsWith("{")` guard + `JSON.parse` of the subprocess line stream live
   * inside the docker/smol adapters; the in-process adapter forwards
   * agentic-pi's already-parsed events straight through. Returns the run's
   * authoritative `RunResult` when the adapter has one (in-process), else
   * `undefined` (docker/smol) — the orchestrator reconstructs it from the
   * accumulated events in that case.
   */
  runAgent(
    taskId: string,
    prompt: string,
    opts: RunAgentOpts,
    onEvent: (record: SandboxEvent) => void,
  ): Promise<RunResult | undefined>;
  /** Run a deterministic shell command (no LLM). Resolves with its raw result. */
  runCommand(taskId: string, command: string, opts: RunCommandOpts): Promise<RawCommandResult>;
  /** Process access for the `claude-code` runtime; only the docker adapter has one. */
  claudeCodePort?(taskId: string): ClaudeCodeExecPort;
  /** Tear down the isolation primitive (container/VM destroy; no-op in-process). */
  dispose(): Promise<void> | void;
  /**
   * The sandbox's cumulative CPU time and memory peak so far, read from its own
   * cgroup (see `resource-usage.ts`). Called just BEFORE {@link dispose} — the
   * cgroup is gone after. Optional: in-process backends have no cgroup of their
   * own, and undefined means "not measured", never zero.
   */
  usage?(): Promise<ResourceUsage | undefined>;
}

/**
 * The **intent-only** egress value object. The orchestrator decides *what is
 * allowed* once (hosts already merged with any OTEL collector hosts); each
 * adapter translates it to its *mechanism* — docker `--dns` strict/open, smol
 * `--allow-host`, in-process `allowedHttpHosts` / `["*"]`. The `172.30.x.x`
 * constants and the `"*"` sentinel live inside the adapters, never here.
 */
export interface EgressPolicy {
  /** True iff a phase opted out of the allowlist (`unrestricted_egress`). */
  unrestricted: boolean;
  /** Allowed apex hostnames when not unrestricted (incl. collector hosts). */
  hosts: string[];
}

/** The repo pre-clone descriptor handed to {@link Sandbox.provision}. */
export interface PrePopulateSpec {
  owner: string;
  repo: string;
  branch: string;
  token: string;
  /**
   * The PR's base branch. When set (and different from the head `branch`), the
   * pre-clone additionally fetches it and deepens both refs until they share a
   * merge-base, so `git diff origin/<baseBranch>...HEAD` — the three-dot PR diff
   * the review agent AND post-review anchor against — resolves in the workspace.
   * A shallow head clone otherwise omits the base entirely. Only meaningful for
   * PR-diff workflows (pr-review / pr-fix); harmless elsewhere.
   */
  baseBranch?: string;
  /**
   * Fetch the head from this ref instead of `branch` — `refs/pull/<N>/head`
   * for a fork PR, whose head branch is not on origin. `branch` stays the local
   * branch name. See `PrePopulate.headFetchRef` in `sandbox/index.ts`.
   */
  headFetchRef?: string;
  runId?: string;
  shallow?: boolean;
  /**
   * Recreate the checkout from the default branch on a fresh (different-run)
   * provision instead of refreshing the existing feature branch: delete any
   * leftover checkout and clone the default branch, then create `branch`
   * locally off it. Set for `build` so a re-triggered incomplete build starts
   * again from current `main` (issue #153). A same-run provision still
   * preserves the workspace.
   */
  recreateFromBase?: boolean;
}

/** What {@link Sandbox.provision} hands back to the orchestrator. */
export interface ProvisionResult {
  /** Host dir backing the workspace (where the orchestrator stages files). */
  hostWorkspaceDir: string;
  /** Working directory the agent/command process runs in (sandbox-visible). */
  agentCwd: string;
  /**
   * The SAME directory as {@link agentCwd}, addressed from the harness process.
   *
   * They differ on the container backends — docker's agent runs at
   * `/home/agent/workspace/<repo>` while the harness sees
   * `<stateDir>/sandboxes/<taskId>/<repo>` — and the harness needs the second
   * whenever it has to READ what a phase wrote (or write something a phase will
   * read) without going through a shell. `hostWorkspaceDir` is not that path:
   * it is the workspace ROOT, one level above a pre-cloned checkout, and that
   * one level is exactly the ambiguity that lost 23 of 120 survey branches
   * their obligations (see `FanoutBranchSchema.context_file`).
   *
   * **On `kubernetes` this is an in-pod path that does not exist on the harness
   * host** — the same caveat `hostWorkspaceDir` already carries there. Callers
   * must treat a failed read as "not available on this backend" and degrade,
   * never as "the file is absent".
   */
  hostAgentCwd: string;
  /**
   * The harness-only state dir of this workspace (`workspace-state.ts`):
   * beside the sandboxes root, mounted into no sandbox. Where the checkpoint
   * manifests live. Absent when the workspace is not on this host
   * (kubernetes), which turns checkpoints off.
   */
  hostStateDir?: string;
}

export type SandboxEvent = Record<string, unknown>;

/**
 * Raw process access to a provisioned sandbox, for the `claude-code` runtime:
 * run a command as the `agent` user (argv, never a shell string from the
 * caller), or stream one's stdout lines. Docker only.
 */
export interface ClaudeCodeExecPort {
  exec(
    argv: string[],
    /**
     * `credentialEnv` reaches only this one process, off the argv — the same
     * contract as {@link RunAgentOpts.credentialEnv}. Only the exec that
     * starts the Claude session passes it.
     */
    opts?: { stdin?: string; timeoutMs?: number; cwd?: string; credentialEnv?: Record<string, string> },
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  stream(argv: string[], onLine: (line: string) => void): { stop(): void; done: Promise<number> };
}

export interface RunAgentOpts {
  model: string;
  thinking?: ThinkingLevel;
  /** agentic-pi github profile (`read` | `issues-write` | … ). */
  profile?: GitAccessProfile;
  /** Base inner-run env (git identity); adapters merge their own OTEL/HOME. */
  sandboxEnv: Record<string, string>;
  /**
   * The model credential for THIS turn's model only — its provider's API key,
   * the model gateway's placeholder, or an OAuth token. Container backends only
   * (docker / smol / kubernetes); the in-process adapter ignores it, since its
   * model call runs host-side. Never part of the container's own env: each
   * adapter attaches it to the one agent process, through a channel that keeps
   * the value off argv (docker `exec -e NAME` with the value in the CLI's env,
   * smol `--secret-env`, the k8s per-pod creds Secret). Commands never get it.
   */
  credentialEnv?: Record<string, string>;
  agentCwd: string;
  skillDirs?: string[];
  webSearch?: boolean;
  webSearchProvider?: "tavily" | "brave" | "exa";
  /**
   * Load the checkout's own pi config (`.pi/settings.json`, `.pi/extensions`,
   * `.pi/SYSTEM.md`, …). The orchestrator decides it from the operator's
   * `pi.trustProject` (never for a fork PR); unset = untrusted, agentic-pi's
   * default. Each adapter forwards it as-is and decides nothing itself.
   */
  trustProject?: boolean;
  /**
   * The turn's pi configuration (codemode, tool search, settings, MCP servers,
   * extension paths) — **in-process adapter only**, passed to agentic-pi's
   * `run({ piConfig })`. Holds no secret. The container backends get the same
   * JSON (less the extension paths) as `AGENTIC_PI_PI_CONFIG` in
   * {@link sandboxEnv}, set by the orchestrator.
   */
  piConfig?: PiRunConfig;
  /**
   * The values `${VAR}` in {@link piConfig} resolves from (MCP secrets, OAuth
   * access tokens) — **in-process adapter only** (`run({ piEnv })`), so the
   * in-process agent never reads them off the shared `process.env`. The
   * container backends get them in {@link piSecrets}.
   */
  piEnv?: Record<string, string>;
  /**
   * The same secrets for the **container backends** (docker / smol /
   * kubernetes): written as the first line of the agent's stdin (a
   * `{"env":{…}}` frame, `--stdin-secrets`; see `sandbox/stdin-secrets.ts`),
   * never as env, argv or a `-e` flag — a process's env is readable at
   * `/proc/<pid>/environ` by the model's same-UID shell. Set (possibly `{}`)
   * exactly when the turn has a pi config; undefined leaves stdin the bare prompt.
   */
  piSecrets?: Record<string, string>;
  /**
   * The run's agent context (the bot's persona + hard rules) and the sandbox
   * path it notionally lives at (`sandboxPathFor("AGENTS.md")`, the workspace
   * root). Handed to agentic-pi as text — `run({ agentContext })` in process,
   * the stdin frame on the container backends — and never written into the
   * agent-writable workspace. agentic-pi places it where pi's context-file walk
   * would have found that file. Unset ⇒ none.
   */
  agentContext?: { path: string; content: string };
  /**
   * Staged pi extension paths (sandbox-visible, under the workspace) — the
   * **container backends'** repeated `--extension <path>`. In-process, the
   * paths travel in {@link piConfig}.extensionPaths instead.
   */
  piExtensionPaths?: string[];
  /** Test/eval escape hatch — only honoured by the in-process adapter. */
  githubApiBaseUrl?: string;
  /**
   * Credential store (`auth.json`) agentic-pi points Pi's AuthStorage at for
   * model auth — carries OAuth subscription logins (Codex / Claude Pro /
   * Copilot). Only meaningful for the in-process adapter (none/gondolin), where
   * the model call runs host-side so a host path resolves; the docker adapter
   * ignores it (its model call is in-container) and relies on env tokens.
   */
  authFile?: string;
  /**
   * Provider endpoint overrides (issue #373) — where the model call actually
   * goes when a deployment fronts its providers with a gateway. Only the
   * in-process adapter needs it as an argument; the container backends read the
   * same payload out of the sandbox env (`AGENTIC_PI_PROVIDERS`), which the
   * executor sets for every backend.
   */
  providers?: Record<string, unknown>;
  /**
   * Wall-clock budget for this agent run, in seconds: the phase's own
   * `timeout_seconds` when it set one, else `sandbox.agentTimeoutSeconds`.
   * Resolved by the orchestrator from config — adapters never default it
   * (issue #385). Enforced by the docker/smol drivers' kill timer and the k8s
   * pod's `activeDeadlineSeconds`; the in-process adapter has no wall-clock
   * kill of its own.
   */
  timeoutSeconds: number;
  /**
   * The run's effective (repo-clamped) `gate.timeoutSeconds`. Passed to
   * agentic-pi on EVERY run — `--gate-timeout` for the container backends,
   * `gateTimeoutSeconds` for the in-process adapter.
   */
  gateTimeoutSeconds: number;
  /**
   * The phase's resolved `command_policy` (issue #403). The in-process adapter
   * passes it to `run()`; the container backends receive the same JSON as
   * `AGENTIC_PI_COMMAND_POLICY` in {@link sandboxEnv}, set by the orchestrator.
   */
  commandPolicy?: CommandPolicy;
  /**
   * Stops the turn early (a cancelled durable run or a timed-out step; #435).
   * Each adapter wires it into its own kill path — see `sandbox/abort.ts` —
   * and rejects with `SandboxAbortedError`. The YAML engine never sets it.
   */
  signal?: AbortSignal;
}

export interface RunCommandOpts {
  cwd: string;
  /** Extra env forwarded into the command (upstream phase outputs, etc.). */
  sandboxEnv?: Record<string, string>;
  timeoutSeconds: number;
  /** Kills the command early (see {@link RunAgentOpts.signal}); it then exits `ABORTED_EXIT_CODE`. */
  signal?: AbortSignal;
}

export interface RawCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Construction-time opts for {@link sandboxFor} / each adapter. */
export interface SandboxFactoryOpts {
  taskId: string;
  egress: EgressPolicy;
  /** Env forwarded into the sandbox (provider keys, minted GITHUB_TOKEN, …). */
  env: Record<string, string>;
  stateDir: string;
  sandboxDir?: string;
  /** Run the agent in this `<workspace>/<repoSubdir>/` subdir (pre-seeded by the
   * caller) instead of the workspace root — see {@link ExecutorConfig.repoSubdir}. */
  repoSubdir?: string;
  /** Docker image override (the browser-QA image for `sandbox_image: qa`). */
  imageName?: string;
  otel?: OtelConfig;
  /**
   * Dependency services this phase runs against, already admitted against the
   * operator's bounds (`docs/plans/sandbox-services`).
   *
   * **Intent only**, exactly like {@link EgressPolicy} above: the set says *which*
   * services are wanted; each adapter owns the mechanism — kubernetes native sidecars,
   * docker containers joined to the sandbox's network namespace. Nothing about
   * `restartPolicy: Always` or `--network container:` appears at this level.
   *
   * Undefined or empty means none, which is every run until a repo declares some.
   */
  services?: ServiceSet;
}

export type SandboxFactory = (backend: SandboxBackend, opts: SandboxFactoryOpts) => Sandbox;

/**
 * Inner-run git identity, shared by every adapter's agent path. Takes the
 * resolved bot login (e.g. `last-light[bot]` / `nearform-lastlight[bot]`) so
 * agent commits are attributed to the actual App — including a `BOT_LOGIN`
 * override, which the caller resolves before passing it here.
 *
 * When `gitToken` is present it also injects the github.com-scoped
 * `http.extraheader` (Basic `x-access-token:<token>`) via `GIT_CONFIG_*`, so
 * both the agent's own `git push` and agentic-pi's in-sandbox
 * `github_clone_repo` authenticate with no token ever touching disk or a clone
 * URL. This env reaches every backend's agent git (docker `exec -e`, in-process
 * child env — the same proven seam as `safe.directory`). See
 * {@link githubExtraheaderValue}.
 */
export function agentGitIdentityEnv(botLogin: string, gitToken?: string): Record<string, string> {
  const login = botLogin;
  const env: Record<string, string> = {
    GIT_AUTHOR_NAME: login,
    GIT_AUTHOR_EMAIL: `${login}@users.noreply.github.com`,
    GIT_COMMITTER_NAME: login,
    GIT_COMMITTER_EMAIL: `${login}@users.noreply.github.com`,
    // /workspace is a host-UID bind mount into a different-UID guest; git refuses
    // to operate without an explicit safe-directory. GIT_CONFIG_* avoids needing
    // a writeable ~/.gitconfig.
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "*",
  };
  if (gitToken) {
    env.GIT_CONFIG_COUNT = "2";
    env.GIT_CONFIG_KEY_1 = GITHUB_EXTRAHEADER_KEY;
    env.GIT_CONFIG_VALUE_1 = githubExtraheaderValue(gitToken);
  }
  return env;
}

/**
 * The single factory replacing the `if (backend === …)` ladder. Given a
 * backend and construction opts, returns the matching adapter. Docker's
 * old null-fallback is now a thrown error from `provision` (the orchestrator's
 * bracket surfaces it), so this never returns null.
 */
export function sandboxFor(backend: SandboxBackend, opts: SandboxFactoryOpts): Sandbox {
  switch (backend) {
    case "docker":
      return new DockerSandbox(opts);
    case "smol":
      return new SmolSandbox(opts);
    case "gondolin":
      return new InProcessSandbox("gondolin", opts);
    case "none":
      return new InProcessSandbox("none", opts);
    case "kubernetes": {
      const k = resolveKubernetesConfig();
      return new KubernetesSandbox(opts, {
        namespace: k.namespace,
        image: opts.imageName ?? k.image,
        storageClassName: k.storageClassName,
        workspaceSize: k.workspaceSize,
        runAsUser: k.runAsUser,
        harnessEndpoint: k.harnessEndpoint,
        harnessNamespace: k.harnessNamespace,
        harnessPodLabels: k.harnessPodLabels,
        forwarderImage: k.forwarderImage,
        resources: k.resources,
      });
    }
    default: {
      const _exhaustive: never = backend;
      throw new Error(`unhandled sandbox backend: ${String(backend)}`);
    }
  }
}

// ── Docker adapter ──────────────────────────────────────────────────

/**
 * Wraps the docker container driver ({@link DockerDriver}) + the
 * `createTaskSandbox` provisioning helper. Egress is the strict/open coredns
 * pair selected by `--dns`; the host constants live here.
 */
class DockerSandbox implements Sandbox {
  readonly backend: SandboxBackend = "docker";
  private sbx?: { sandbox: DockerDriver; workDir: string; cleanup: () => Promise<void> };
  private agentCwd = DOCKER_WORKSPACE_DIR;

  constructor(private readonly opts: SandboxFactoryOpts) {}

  /** This workspace's harness-only state dir, keyed by the taskId (see `workspace-state.ts`). */
  private stateDir(): string {
    return workspaceStateDir(sandboxRoot(this.opts.stateDir, this.opts.sandboxDir), this.opts.taskId);
  }

  async provision(pre?: PrePopulateSpec): Promise<ProvisionResult> {
    // Strict allowlist by default; an `unrestricted_egress` phase joins the
    // open network (its own coredns + nginx) instead. The driver turns the mode
    // into the network and `--dns` (src/sandbox/sandbox-networks.ts).
    const egressMode = sandboxEgressMode(this.opts.egress.unrestricted);

    // A host-built sandbox profile image (issue #179) can't be pulled, so a
    // missing one would surface as a docker pull error and then the generic
    // "no docker sandbox" below. Say what is actually wrong. Failing the phase
    // rather than running stock: the repo was promised a toolchain.
    const image = this.opts.imageName;
    if (image && isHostBuiltProfileImage(image) && !localImageExists(image)) {
      throw new Error(
        `Sandbox profile image ${image} is not built on this host. Run \`lastlight server update\` ` +
          `(or \`lastlight server build\`) after adding the profile to sandbox.profiles.`,
      );
    }

    const sbx = await createTaskSandbox({
      taskId: this.opts.taskId,
      stateDir: this.opts.stateDir,
      sandboxDir: this.opts.sandboxDir,
      env: this.opts.env,
      prePopulate: pre,
      egressMode,
      imageName: this.opts.imageName,
    });
    if (!sbx) {
      throw new Error(
        "LASTLIGHT_SANDBOX=docker but no docker sandbox was available. " +
          "Install Docker and build the sandbox image, or set LASTLIGHT_SANDBOX=gondolin / none.",
      );
    }
    this.sbx = sbx;
    // Services join the sandbox container's network namespace, so they can only start
    // once it exists — hence here, after createTaskSandbox, not before. `dispose` tears
    // them down in the opposite order (see DockerSandbox.destroy).
    if (this.opts.services && !this.opts.services.isEmpty) {
      await sbx.sandbox.startServices(this.opts.taskId, this.opts.services);
    }
    this.agentCwd = pre ? `${DOCKER_WORKSPACE_DIR}/${pre.repo}` : DOCKER_WORKSPACE_DIR;
    // The guest path and the host path are the two ends of ONE bind mount, so
    // they are derived from one `pre.repo` here rather than recomputed by a
    // caller that would have to know this backend's layout.
    return {
      hostWorkspaceDir: sbx.workDir,
      agentCwd: this.agentCwd,
      hostAgentCwd: pre ? join(sbx.workDir, pre.repo) : sbx.workDir,
      hostStateDir: this.stateDir(),
    };
  }

  stageSkills(phaseKey: string, skillPaths: string[] | undefined): string[] | undefined {
    if (!this.sbx) throw new Error("DockerSandbox.stageSkills before provision");
    // Copy (not symlink): the agent's tools run inside the container and host
    // symlink targets wouldn't resolve there. Map host dests → in-container paths.
    const staged = stageSkillBundle(this.sbx.workDir, phaseKey, skillPaths);
    if (!staged) return undefined;
    return staged.map((d) => `${DOCKER_WORKSPACE_DIR}/${relative(this.sbx!.workDir, d)}`);
  }

  stagePiExtensions(stepKey: string, hostPaths: string[] | undefined): string[] | undefined {
    if (!this.sbx) throw new Error("DockerSandbox.stagePiExtensions before provision");
    // Copied under the bind-mounted workspace, like the skill bundle.
    const staged = stagePiExtensionBundle(this.sbx.workDir, stepKey, hostPaths, "copy");
    if (!staged) return undefined;
    return staged.map((d) => `${DOCKER_WORKSPACE_DIR}/${relative(this.sbx!.workDir, d)}`);
  }

  sandboxPathFor(relPath: string): string {
    return `${DOCKER_WORKSPACE_DIR}/${relPath}`;
  }

  async runAgent(
    taskId: string,
    prompt: string,
    opts: RunAgentOpts,
    onEvent: (record: SandboxEvent) => void,
  ): Promise<RunResult | undefined> {
    if (!this.sbx) throw new Error("DockerSandbox.runAgent before provision");
    await this.sbx.sandbox.runAgent(taskId, prompt, {
      model: opts.model,
      thinking: opts.thinking,
      profile: opts.profile,
      sandboxEnv: this.innerAgentEnv(opts.sandboxEnv),
      credentialEnv: opts.credentialEnv,
      agentCwd: opts.agentCwd,
      skillDirs: opts.skillDirs,
      webSearch: opts.webSearch,
      webSearchProvider: opts.webSearchProvider,
      trustProject: opts.trustProject,
      extensionPaths: opts.piExtensionPaths,
      stdinSecrets: opts.piSecrets,
      agentContext: opts.agentContext,
      timeoutSeconds: opts.timeoutSeconds,
      gateTimeoutSeconds: opts.gateTimeoutSeconds,
      onLine: parseLine(onEvent),
      signal: opts.signal,
    });
    return undefined;
  }

  async runCommand(taskId: string, command: string, opts: RunCommandOpts): Promise<RawCommandResult> {
    if (!this.sbx) throw new Error("DockerSandbox.runCommand before provision");
    return this.sbx.sandbox.runCommand(taskId, command, {
      cwd: opts.cwd,
      sandboxEnv: opts.sandboxEnv,
      timeoutSeconds: opts.timeoutSeconds,
      onLine: () => {},
      signal: opts.signal,
    });
  }

  claudeCodePort(taskId: string): ClaudeCodeExecPort {
    if (!this.sbx) throw new Error("DockerSandbox.claudeCodePort before provision");
    return this.sbx.sandbox.claudeCodePort(taskId);
  }

  async dispose(): Promise<void> {
    if (this.sbx) await this.sbx.cleanup();
  }

  async usage(): Promise<ResourceUsage | undefined> {
    return this.sbx?.sandbox.readUsage(this.opts.taskId);
  }

  /** Git identity + (inside-container) OTEL collector env. */
  private innerAgentEnv(base: Record<string, string>): Record<string, string> {
    const otel =
      this.opts.otel?.enabled && this.opts.otel.forwardToSandbox
        ? getDockerSandboxOtelEnv(process.env, sandboxEgressMode(this.opts.egress.unrestricted))
        : {};
    return { ...otel, ...base };
  }
}

// ── smol adapter ────────────────────────────────────────────────────

/**
 * Wraps the smolvm micro-VM driver ({@link SmolDriver}). Egress is native
 * per-machine `--allow-host`; unrestricted → null (open). Provisioning boots
 * the VM first, then probes the share-backed host dir before cloning into it.
 */
class SmolSandbox implements Sandbox {
  readonly backend: SandboxBackend = "smol";
  private driver?: SmolDriver;
  private agentCwd = SMOL_WORKSPACE_DIR;
  private hostWorkspaceDir = "";

  constructor(private readonly opts: SandboxFactoryOpts) {}

  /** This workspace's harness-only state dir, keyed by the taskId (see `workspace-state.ts`). */
  private stateDir(): string {
    return workspaceStateDir(sandboxRoot(this.opts.stateDir, this.opts.sandboxDir), this.opts.taskId);
  }

  async provision(pre?: PrePopulateSpec): Promise<ProvisionResult> {
    if (!smolAvailable()) {
      throw new Error(
        "LASTLIGHT_SANDBOX=smol but the smolvm CLI is not available. " +
          "Install smolvm (https://smolmachines.com) and start `smolvm serve`, " +
          "or set LASTLIGHT_SANDBOX=docker / gondolin / none.",
      );
    }
    // Boot FIRST (workspace dir mounted), then provision the probed share. No
    // pre-clone here — see SmolSandbox.resolveHostWorkspace for why the mount
    // source isn't always the share root.
    const workDir = setupTaskWorktree({
      taskId: this.opts.taskId,
      stateDir: this.opts.stateDir,
      sandboxDir: this.opts.sandboxDir,
    });
    this.driver = new SmolDriver({
      env: this.opts.env,
      allowHosts: this.opts.egress.unrestricted ? null : this.opts.egress.hosts,
    });
    const machine = await this.driver.create({ taskId: this.opts.taskId, worktreePath: workDir });
    const hostWs = machine.hostWorkspace;
    // The marker is keyed by the taskId (beside the sandboxes root), not by
    // hostWs, which may be a share carved inside the mounted dir.
    if (pre) {
      prePopulateWorkspace(hostWs, pre, this.stateDir());
    }
    this.hostWorkspaceDir = hostWs;
    this.agentCwd = pre ? `${SMOL_WORKSPACE_DIR}/${pre.repo}` : SMOL_WORKSPACE_DIR;
    return {
      hostWorkspaceDir: hostWs,
      agentCwd: this.agentCwd,
      hostAgentCwd: pre ? join(hostWs, pre.repo) : hostWs,
      hostStateDir: this.stateDir(),
    };
  }

  stageSkills(phaseKey: string, skillPaths: string[] | undefined): string[] | undefined {
    const staged = stageSkillBundle(this.hostWorkspaceDir, phaseKey, skillPaths);
    if (!staged) return undefined;
    return staged.map((d) => `${SMOL_WORKSPACE_DIR}/${relative(this.hostWorkspaceDir, d)}`);
  }

  stagePiExtensions(stepKey: string, hostPaths: string[] | undefined): string[] | undefined {
    const staged = stagePiExtensionBundle(this.hostWorkspaceDir, stepKey, hostPaths, "copy");
    if (!staged) return undefined;
    return staged.map((d) => `${SMOL_WORKSPACE_DIR}/${relative(this.hostWorkspaceDir, d)}`);
  }

  sandboxPathFor(relPath: string): string {
    return `${SMOL_WORKSPACE_DIR}/${relPath}`;
  }

  async runAgent(
    taskId: string,
    prompt: string,
    opts: RunAgentOpts,
    onEvent: (record: SandboxEvent) => void,
  ): Promise<RunResult | undefined> {
    if (!this.driver) throw new Error("SmolSandbox.runAgent before provision");
    await this.driver.runAgent(taskId, prompt, {
      model: opts.model,
      thinking: opts.thinking,
      profile: opts.profile,
      sandboxEnv: opts.sandboxEnv,
      credentialEnv: opts.credentialEnv,
      agentCwd: opts.agentCwd,
      skillDirs: opts.skillDirs,
      webSearch: opts.webSearch,
      webSearchProvider: opts.webSearchProvider,
      trustProject: opts.trustProject,
      extensionPaths: opts.piExtensionPaths,
      stdinSecrets: opts.piSecrets,
      agentContext: opts.agentContext,
      timeoutSeconds: opts.timeoutSeconds,
      gateTimeoutSeconds: opts.gateTimeoutSeconds,
      onLine: parseLine(onEvent),
      signal: opts.signal,
    });
    return undefined;
  }

  async runCommand(taskId: string, command: string, opts: RunCommandOpts): Promise<RawCommandResult> {
    if (!this.driver) throw new Error("SmolSandbox.runCommand before provision");
    return this.driver.runCommand(taskId, command, {
      cwd: opts.cwd,
      sandboxEnv: opts.sandboxEnv,
      timeoutSeconds: opts.timeoutSeconds,
      onLine: () => {},
      signal: opts.signal,
    });
  }

  async dispose(): Promise<void> {
    if (this.driver) await this.driver.destroy(this.opts.taskId);
  }
}

// ── In-process adapter (gondolin / none) ────────────────────────────

/**
 * **One** adapter for the two in-process backends, parameterized by
 * `mode: 'gondolin' | 'none'`. The two differ only in agentic-pi's `sandbox`
 * arg and a `HOME` override. Owns the lazy `import("agentic-pi")`.
 *
 * Because the agent runs **in the harness process**, this adapter never writes
 * to `process.env` — everything per-run is an explicit `agenticRun()` argument.
 * See `runAgent` (issue #215).
 *
 * The `mode` flag is a **tombstone** for gondolin's planned removal — when
 * gondolin is retired it collapses to single-mode `none`.
 */
class InProcessSandbox implements Sandbox {
  readonly backend: SandboxBackend;
  private hostWorkspaceDir = "";
  private agentCwd = "";

  constructor(
    private readonly mode: "gondolin" | "none",
    private readonly opts: SandboxFactoryOpts,
  ) {
    this.backend = mode;
  }

  async provision(pre?: PrePopulateSpec): Promise<ProvisionResult> {
    const workDir = setupTaskWorktree({
      taskId: this.opts.taskId,
      stateDir: this.opts.stateDir,
      sandboxDir: this.opts.sandboxDir,
      prePopulate: pre,
    });
    this.hostWorkspaceDir = workDir;
    // When pre-cloned, cwd is the checkout so the agent runs inside the repo
    // with no `cd` preamble; otherwise the workspace root. `repoSubdir` lets a
    // caller that pre-seeded a `<workspace>/<repo>/` checkout nest the cwd the
    // same way without a clone (the evals harness) — workDir (the root) stays
    // hostWorkspaceDir so AGENTS.md/skills remain siblings outside the repo.
    if (pre) {
      this.agentCwd = join(workDir, pre.repo);
    } else if (this.opts.repoSubdir) {
      this.agentCwd = join(workDir, this.opts.repoSubdir);
      mkdirSync(this.agentCwd, { recursive: true });
    } else {
      this.agentCwd = workDir;
    }
    // In-process: the agent IS the harness process, so the two views coincide.
    return {
      hostWorkspaceDir: workDir,
      agentCwd: this.agentCwd,
      hostAgentCwd: this.agentCwd,
      hostStateDir: workspaceStateDir(sandboxRoot(this.opts.stateDir, this.opts.sandboxDir), this.opts.taskId),
    };
  }

  stageSkills(phaseKey: string, skillPaths: string[] | undefined): string[] | undefined {
    // Copied, on both modes, as docker does (#650). none: at the workspace ROOT
    // (host FS fully visible). A link there resolved, but an agent's search that
    // doesn't follow links (`find`) saw an empty folder and concluded its skill
    // wasn't staged. gondolin mounts ONLY cwd into the guest, so its bundle is
    // staged under the repo (inside the mount): a link's target, the skill source
    // in the install tree, isn't mounted and would dangle. The gondolin bundle is
    // added to the checkout's local `.git/info/exclude` so it's never committed.
    const gondolin = this.mode === "gondolin";
    const skillRoot = gondolin ? this.agentCwd : this.hostWorkspaceDir;
    const staged = stageSkillBundle(skillRoot, phaseKey, skillPaths);
    if (staged && gondolin) excludeFromGit(this.agentCwd, SKILL_BUNDLE_ROOT);
    return staged; // paths inside cwd → agentic-pi maps them into the guest's /workspace
  }

  stagePiExtensions(_stepKey: string, hostPaths: string[] | undefined): string[] | undefined {
    // Nothing is staged: the overlay's own files are handed over as they are.
    // pi loads extensions in the HARNESS process on both in-process backends
    // (gondolin's VM runs only the tools), so a copy in the workspace would be
    // code the checkout controls around it — a planted `node_modules` a bare
    // import resolves to, or a lazily-imported sibling the agent rewrites —
    // executed beside the harness's credentials. The overlay is operator-owned
    // and mounted read-only.
    return hostPaths?.length ? [...hostPaths] : undefined;
  }

  sandboxPathFor(relPath: string): string {
    return join(this.hostWorkspaceDir, relPath);
  }

  async runAgent(
    _taskId: string,
    prompt: string,
    opts: RunAgentOpts,
    onEvent: (record: SandboxEvent) => void,
  ): Promise<RunResult | undefined> {
    // This adapter does NOT write to `process.env`. It used to splice the whole
    // sandbox env in for the call and restore it after, which was unsound: the
    // agent runs *in the harness process*, so that env is shared with every
    // other concurrent run — a per-run value written there is readable and
    // clobberable by all of them, and interleaved restores don't converge
    // (issue #215). Anything genuinely per-run therefore travels as an explicit
    // argument: `githubAuthEnv` (this run's GitHub credential), `authFile` (the
    // model credential store), `sandboxEnv` (git identity + the gondolin VM's
    // env), `cwd`, `allowedHttpHosts`.
    //
    // What the splice actually carried — provider API keys, web-search keys,
    // OTEL config — is process-wide harness configuration that `prepareRun`
    // copies verbatim out of `process.env` (see `getOtelEnvForSandbox`), so
    // writing it back was a no-op with a race attached. agentic-pi and pi-ai
    // read that same ambient env directly, which is correct for values that are
    // identical for every run.
    // gondolin matches hostnames exactly, so each host also needs its `*.`
    // form (issue #503). Under `none` there is no VM and nothing is enforced,
    // so the list is passed as it is.
    const allowedHttpHosts = this.opts.egress.unrestricted
      ? [ALLOW_ALL_SENTINEL]
      : this.mode === "gondolin"
        ? gondolinHostPatterns(this.opts.egress.hosts)
        : this.opts.egress.hosts;
    // Loaded lazily: agentic-pi transitively poisons the global undici
    // dispatcher on import, which would break the harness's own fetch. The
    // dynamic import keeps the harness clean unless an in-process run happens.
    const { run: agenticRun }: { run: typeof agenticRunType } = await import("agentic-pi");
    // With a pi config, `piEnv` is ALWAYS passed — `{}` when the turn has no
    // secrets — because agentic-pi falls back to `process.env` for `${VAR}`
    // when it is unset, and the harness's env (every provider key) is shared
    // by every in-process run.
    const piOptions = opts.piConfig
      ? {
          piConfig: opts.piConfig as Parameters<typeof agenticRunType>[0]["piConfig"],
          piEnv: opts.piEnv ?? {},
        }
      : {};
    const result = await agenticRun({
      ...piOptions,
      // The persona as text: pi places it where its context-file walk would
      // have found `<workspace>/AGENTS.md`.
      ...(opts.agentContext ? { agentContext: opts.agentContext } : {}),
      model: opts.model,
      prompt,
      thinking: opts.thinking,
      profile: opts.profile,
      authFile: opts.authFile,
      githubApiBaseUrl: opts.githubApiBaseUrl,
      // This adapter runs the model call in the harness process, which never
      // sees the sandbox env — so the endpoint overrides travel as an argument.
      providers: opts.providers as Parameters<typeof agenticRunType>[0]["providers"],
      // This run's GitHub credential, threaded per-run rather than through the
      // shared process.env. Authoritative even when empty — agentic-pi must
      // never fall back to the harness's ambient App PEM / host PAT for an
      // agent whose profile was downscoped.
      githubAuthEnv: githubAuthEnvFrom(this.opts.env),
      sandbox: this.mode === "gondolin" ? "gondolin" : "none",
      sandboxEnv: this.innerAgentEnv(opts.sandboxEnv),
      cwd: opts.agentCwd,
      noSession: true,
      skillPaths: opts.skillDirs,
      // A phase's `skills:` key is the WHOLE list, not a starting point.
      // Without this, Pi's own discovery runs and every skill that happens to
      // be on the host joins the catalogue: measured 2026-09-22, all 69 agent
      // sessions of an 8-case eval arm carried the operator's personal
      // `~/.agents/skills` (writing-great-skills, tdd, to-prd, triage, …) into
      // a `pr-review` reviewer that had declared exactly `[survey-pass]`. That
      // makes a measurement machine-dependent and puts unreviewed instructions
      // in front of a `repo-write` agent. Same shape as `--no-web-search`
      // below/in docker.ts: an ambient capability is ON unless switched off.
      // Pi loads explicit `skillPaths` even with this set, so the declared
      // list still arrives — it is the ONLY thing that arrives.
      noSkills: true,
      // pi's agent dir would otherwise be the HARNESS's own ~/.pi/agent,
      // shared by every in-process run: whatever is there (an operator's
      // personal extensions, settings, SYSTEM.md) would join every agent. A
      // fresh, empty one per run. Model auth is unaffected — it comes from
      // `authFile` above — and the checkout's `.pi/` stays untrusted
      // (agentic-pi's default; nothing here sets `trustProject`).
      freshAgentDir: true,
      trustProject: opts.trustProject === true,
      allowedHttpHosts,
      webSearch: opts.webSearch === true,
      webSearchProvider: opts.webSearchProvider,
      // The run's effective gate budget — agentic-pi adds its gate guidance to
      // the bash tool only when this is set, so core always sets it.
      gateTimeoutSeconds: opts.gateTimeoutSeconds,
      commandPolicy: opts.commandPolicy,
      onEvent,
      onWarn: (msg) => logger("agentic").warn(msg),
      // Aborting stops the session: the running tool call is killed and no
      // further model turn starts. agentic-pi resolves rather than throws, so
      // the abort is reported here, as on the container backends.
      signal: opts.signal,
    });
    if (opts.signal?.aborted) throw new SandboxAbortedError("in-process agent", opts.signal.reason);
    return result;
  }

  async runCommand(_taskId: string, command: string, opts: RunCommandOpts): Promise<RawCommandResult> {
    // gondolin / none run the command on the host worktree — the same degraded
    // model those backends already used.
    return runHostCommand(command, {
      cwd: opts.cwd,
      env: { ...process.env, ...this.opts.env, ...(opts.sandboxEnv ?? {}) },
      timeoutMs: opts.timeoutSeconds * 1000,
      signal: opts.signal,
    });
  }

  dispose(): void {
    // No isolation primitive to tear down, and no process state to undo (the
    // run mutates no globals); the worktree is reaped elsewhere.
  }

  /** Git identity + OTEL env + (gondolin only) a HOME override into the VM. */
  private innerAgentEnv(base: Record<string, string>): Record<string, string> {
    const otel = this.opts.otel?.enabled && this.opts.otel.forwardToSandbox ? getOtelEnvForSandbox() : {};
    // gondolin: the VM user inherits HOME from the agentic-pi process (the
    // host's HOME leaks in). Force HOME=/root so `git config --global` /
    // `gh auth status` write to a real path inside the VM. none runs on the
    // host — never override HOME.
    const homeOverride: Record<string, string> =
      this.mode === "gondolin" ? { HOME: "/root", USER: "root", LOGNAME: "root" } : {};
    return { ...otel, ...base, ...homeOverride };
  }
}

/** The in-process backends' output ceiling per stream — what `spawnSync`'s `maxBuffer` was. */
const HOST_COMMAND_MAX_BUFFER = 256 * 1024 * 1024;

/** How long a killed host command's process group gets to exit on SIGTERM before SIGKILL. */
const HOST_COMMAND_KILL_GRACE_MS = 5_000;

/**
 * Run `sh -c <command>` on the host, ASYNCHRONOUSLY.
 *
 * It was `spawnSync`, which blocks the harness's whole event loop for as long
 * as the command runs — every webhook, the admin API, every other run's agent
 * session and a fan-out's sibling branches stall behind one `facts` phase
 * (measured in the evals: the live dashboard served nothing while three cases
 * sat in `facts` for minutes). Same result shape as before: the exit status,
 * 124 for a signal with no status, 1 when the shell could not start; a timeout
 * or an overflowing stream kills the command with SIGTERM, and a timeout reads
 * `timedOut`.
 *
 * The command runs in its OWN process group (`detached`), and a kill signals
 * the whole group. `sh -c` forks a child for anything it does not exec (a
 * compound command always; a lone one too under dash, Linux's `sh`), and
 * killing only `sh` orphaned that child — which kept stdout/stderr open, so the
 * call did not return until the child exited on its own, timeout or not. A
 * group that ignores SIGTERM gets SIGKILL after {@link HOST_COMMAND_KILL_GRACE_MS}.
 */
export function runHostCommand(
  command: string,
  opts: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxBuffer?: number; signal?: AbortSignal },
): Promise<RawCommandResult> {
  const maxBuffer = opts.maxBuffer ?? HOST_COMMAND_MAX_BUFFER;
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let settled = false;
    const child = spawn("sh", ["-c", command], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let killTimer: NodeJS.Timeout | undefined;
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        // A negative pid signals the process group the detached spawn leads.
        if (child.pid !== undefined) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // The group is already gone.
      }
    };
    const killGroup = () => {
      if (killTimer) return;
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), HOST_COMMAND_KILL_GRACE_MS);
      killTimer.unref();
    };
    const timer =
      opts.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killGroup();
          }, opts.timeoutMs)
        : undefined;
    // An abort kills the group exactly as the timeout does, and reports `ABORTED_EXIT_CODE`.
    let aborted = false;
    const detachAbort = whenAborted(opts.signal, () => {
      aborted = true;
      killGroup();
    });
    const collect = (chunks: Buffer[], add: (n: number) => number) => (chunk: Buffer) => {
      if (add(chunk.length) > maxBuffer) {
        killGroup();
        return;
      }
      chunks.push(chunk);
    };
    child.stdout.on("data", collect(out, (n) => (outBytes += n)));
    child.stderr.on("data", collect(err, (n) => (errBytes += n)));
    const finish = (result: RawCommandResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      detachAbort();
      resolve(aborted ? { ...result, exitCode: ABORTED_EXIT_CODE, timedOut: false } : result);
    };
    child.on("error", (e) =>
      finish({ exitCode: 1, stdout: Buffer.concat(out).toString("utf-8"), stderr: `${Buffer.concat(err).toString("utf-8")}${e.message}`, timedOut }),
    );
    child.on("close", (code, signal) =>
      finish({
        exitCode: code ?? (signal ? 124 : 1),
        stdout: Buffer.concat(out).toString("utf-8"),
        stderr: Buffer.concat(err).toString("utf-8"),
        timedOut: timedOut && signal === "SIGTERM",
      }),
    );
  });
}

// ── FakeSandbox (test-only) ─────────────────────────────────────────

export interface FakeBehavior {
  /** Canned parsed pi-event records replayed through `onEvent`. */
  events?: SandboxEvent[];
  /** Throw from `runAgent` to exercise the fallback path. */
  throwOnRunAgent?: Error | string;
  /** Authoritative RunResult `runAgent` returns (else undefined → acc.build). */
  returnRunResult?: RunResult;
  /** Result `runCommand` resolves with (default exit 0, empty output). */
  commandResult?: RawCommandResult;
  /** Throw from `runCommand`. */
  throwOnRunCommand?: Error | string;
  /** Throw from `provision` — e.g. a k8s ResourceQuota rejection at pod-create
   *  time, which happens during provisioning, outside `runAgent`/`runCommand`. */
  throwOnProvision?: Error | string;
  /** What `usage()` reports; omitted → undefined, as an in-process backend. */
  usage?: ResourceUsage;
  /** The exec port `claudeCodePort()` hands out; omitted → it throws. */
  claudeCodePort?: ClaudeCodeExecPort;
  /**
   * `runAgent` / `runCommand` never finish on their own: they wait for their
   * signal, then stop as a real adapter does (the agent rejects with
   * `SandboxAbortedError`, the command exits `ABORTED_EXIT_CODE`).
   */
  hangUntilAborted?: boolean;
  /** What the agent does in its workspace during `runAgent` (writes a file, say), given its cwd. */
  duringRunAgent?: (agentCwd: string) => void | Promise<void>;
}

/** Resolve when `signal` aborts; never, without one. */
function abortedOf(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => whenAborted(signal, resolve));
}

/**
 * In-memory `Sandbox` adapter for unit-testing the orchestrator without
 * Docker/VMs. `provision()` returns a **real** `mkdtemp` workspace (so skill
 * staging + artifact harvest run for real), `runAgent` replays a canned array
 * of pi event records through `onEvent`, and it **records** the opts it
 * received for assertions. Covers Last Light's orchestration, not agentic-pi's
 * semantics.
 *
 * Inject it via the optional `sandboxFactory` on `executeAgent`/`executeCommand`
 * — see {@link FakeSandbox.asFactory}.
 */
export class FakeSandbox implements Sandbox {
  backend: SandboxBackend = "none";
  // Recorded for assertions.
  egress?: EgressPolicy;
  env?: Record<string, string>;
  services?: ServiceSet;
  hostWorkspaceDir = "";
  agentCwd = "";
  /** Captured from the factory opts — see {@link FakeSandbox.provision}. */
  repoSubdir?: string;
  stagedSkillDirs?: string[];
  stagedPiExtensions?: string[];
  receivedAgentOpts?: RunAgentOpts;
  receivedCommandOpts?: RunCommandOpts;
  receivedCommand?: string;
  provisionCalls = 0;
  disposed = false;
  /** Whether `usage()` was read while the sandbox was still live. */
  usageReadBeforeDispose?: boolean;

  constructor(private readonly behavior: FakeBehavior = {}) {}

  /**
   * Build a {@link SandboxFactory} that always returns THIS instance, capturing
   * the construction opts (egress, env, backend) for later inspection.
   */
  asFactory(): SandboxFactory {
    return (backend, opts) => {
      this.backend = backend;
      this.egress = opts.egress;
      this.env = opts.env;
      this.services = opts.services;
      this.repoSubdir = opts.repoSubdir;
      return this;
    };
  }

  async provision(pre?: PrePopulateSpec): Promise<ProvisionResult> {
    this.provisionCalls += 1;
    if (this.behavior.throwOnProvision) throw asError(this.behavior.throwOnProvision);
    const dir = mkdtempSync(join(tmpdir(), "fake-sbx-"));
    this.hostWorkspaceDir = dir;
    // `repoSubdir` is honoured for the same reason {@link InProcessSandbox}
    // honours it: it is how the EVAL harness nests a pre-seeded checkout under
    // the workspace root, and that nesting — cwd one level below the workspace
    // the skill bundle is staged into — is the layout every measured artifact
    // path bug has lived in. A fake that cannot express it cannot test it.
    const subdir = pre?.repo ?? this.repoSubdir;
    this.agentCwd = subdir ? join(dir, subdir) : dir;
    if (subdir) mkdirSync(this.agentCwd, { recursive: true });
    // Harness state beside the workspace, never inside it (as the real backends).
    const hostStateDir = mkdtempSync(join(tmpdir(), "fake-sbx-state-"));
    return { hostWorkspaceDir: dir, agentCwd: this.agentCwd, hostAgentCwd: this.agentCwd, hostStateDir };
  }

  stageSkills(phaseKey: string, skillPaths: string[] | undefined): string[] | undefined {
    // Copied, as every real backend does (#650).
    this.stagedSkillDirs = stageSkillBundle(this.hostWorkspaceDir, phaseKey, skillPaths);
    return this.stagedSkillDirs;
  }

  stagePiExtensions(stepKey: string, hostPaths: string[] | undefined): string[] | undefined {
    this.stagedPiExtensions = stagePiExtensionBundle(this.hostWorkspaceDir, stepKey, hostPaths, "symlink");
    return this.stagedPiExtensions;
  }

  sandboxPathFor(relPath: string): string {
    return join(this.hostWorkspaceDir, relPath);
  }

  async runAgent(
    _taskId: string,
    _prompt: string,
    opts: RunAgentOpts,
    onEvent: (record: SandboxEvent) => void,
  ): Promise<RunResult | undefined> {
    this.receivedAgentOpts = opts;
    if (this.behavior.throwOnRunAgent) throw asError(this.behavior.throwOnRunAgent);
    if (this.behavior.duringRunAgent) await this.behavior.duringRunAgent(this.agentCwd);
    for (const record of this.behavior.events ?? []) onEvent(record);
    if (this.behavior.hangUntilAborted) {
      await abortedOf(opts.signal);
      throw new SandboxAbortedError("fake agent", opts.signal?.reason);
    }
    return this.behavior.returnRunResult;
  }

  claudeCodePort(_taskId: string): ClaudeCodeExecPort {
    if (!this.behavior.claudeCodePort) throw new Error("FakeSandbox has no claudeCodePort configured");
    return this.behavior.claudeCodePort;
  }

  async runCommand(_taskId: string, command: string, opts: RunCommandOpts): Promise<RawCommandResult> {
    this.receivedCommand = command;
    this.receivedCommandOpts = opts;
    if (this.behavior.throwOnRunCommand) throw asError(this.behavior.throwOnRunCommand);
    if (this.behavior.hangUntilAborted) {
      await abortedOf(opts.signal);
      return { exitCode: ABORTED_EXIT_CODE, stdout: "", stderr: "", timedOut: false };
    }
    return this.behavior.commandResult ?? { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }

  async usage(): Promise<ResourceUsage | undefined> {
    this.usageReadBeforeDispose = !this.disposed;
    return this.behavior.usage;
  }

  dispose(): void {
    this.disposed = true;
    try {
      if (this.hostWorkspaceDir) removeAgentTree(this.hostWorkspaceDir);
    } catch {
      /* best effort */
    }
  }
}

// ── helpers ─────────────────────────────────────────────────────────

function asError(e: Error | string): Error {
  return e instanceof Error ? e : new Error(e);
}

/** A session id: what agentic-pi mints (a UUID), never a path. */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** An event type: lower snake case, as every emitter record uses. */
const EVENT_TYPE_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** Every number in `v` (deep) is finite and non-negative. */
function nonNegativeNumbers(v: unknown, depth = 0): boolean {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0;
  if (depth > 4 || v === null || typeof v !== "object") return true;
  return Object.values(v as Record<string, unknown>).every((x) => nonNegativeNumbers(x, depth + 1));
}

/**
 * Wrap an `onEvent(record)` consumer as an `onLine(line)` handler for the
 * subprocess (docker/smol/kubernetes) drivers.
 *
 * The stream is UNTRUSTED. It is agentic-pi's stdout, but a command the agent
 * runs has the same UID and can reopen that pipe (`/proc/<pid>/fd/1`) and
 * write records of its own. So each line must parse to a JSON object with a
 * well-formed `type`, and the stream is pinned to ONE session: the id of the
 * first record (agentic-pi's `session` header, or the `sessionId` of whatever
 * came first). A later `session` header and any record with another (or no)
 * `sessionId` are dropped, so a forged record can't switch the transcript file
 * or the run's session id. Before any session, only a `fatal_error` (agentic-pi
 * failing before it starts) is accepted.
 *
 * What a record can still drive once accepted, and why that is bounded:
 * - `session`: pinned above (the transcript path and `executions.session_id`).
 * - `message_end` / `agent_end`: the run's final text and message list, which
 *   the model already controls; `message_end.message.usage` must be
 *   non-negative, so a forged record can only ADD metered cost, never hide it.
 * - `usage_snapshot`: fallback stats, same non-negative rule.
 * - `fatal_error`, `max_steps_reached`, `tool_execution_end`: the stop reason
 *   of this run only.
 * - `extension_status`, `skills_status`, `command_policy`, `auto_retry_*` and
 *   the rest: display, logs and telemetry only.
 * No record carries a credential, a host path or an identity the harness acts on.
 */
export function parseLine(onEvent: (record: SandboxEvent) => void): (line: string) => void {
  let session: string | undefined;
  return (line: string) => {
    if (!line.startsWith("{")) return;
    let record: SandboxEvent;
    try {
      record = JSON.parse(line) as SandboxEvent;
    } catch {
      return;
    }
    if (record === null || typeof record !== "object" || Array.isArray(record)) return;
    const type = record.type;
    if (typeof type !== "string" || !EVENT_TYPE_RE.test(type)) return;

    if (type === "session") {
      if (session !== undefined) return; // one session per stream
      if (typeof record.id !== "string" || !SESSION_ID_RE.test(record.id)) return;
      session = record.id;
    } else {
      const id = record.sessionId;
      if (session === undefined) {
        if (typeof id === "string" && SESSION_ID_RE.test(id)) session = id;
        else if (!(type === "fatal_error" && id === undefined)) return;
      } else if (id !== session) {
        return;
      }
    }

    if (type === "message_end") {
      const message = record.message as { usage?: unknown } | undefined;
      if (message !== undefined && (message === null || typeof message !== "object")) return;
      if (message && !nonNegativeNumbers(message.usage)) return;
    } else if (type === "usage_snapshot" && !nonNegativeNumbers(record.stats)) {
      return;
    }
    onEvent(record);
  };
}

