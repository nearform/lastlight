import { resolve } from "path";
import { randomUUID } from "crypto";
import { refreshGitAuth, revokeInstallationToken } from "./github/git-auth.js";
import { getInstallationDirectory } from "./github/installations.js";
import {
  GITHUB_PERMISSION_PROFILES,
  type ExecutorConfig,
  type ExecutionResult,
  type GitSandboxAccess,
} from "./github/profiles.js";
import { getRuntimeConfig, type SandboxBackend } from "../config/config.js";
import type { PrePopulateSpec, SandboxFactory } from "../sandbox/sandbox.js";
import {
  WEB_SEARCH_SCOPE,
  applyModelGateway,
  gatewayEndpoints,
  grantGatewayAccess,
  webSearchGatewayEnv,
  type GatewayGrant,
} from "../sandbox/model-gateway.js";
import { sandboxEgressMode } from "../sandbox/sandbox-networks.js";
import { getContainerSandboxOtelEnv, getDockerSandboxOtelEnv, getOtelEnvForSandbox, safeSpanAttributes, withSpan } from "../telemetry/index.js";
import { OI, SpanKind, splitProviderModel } from "../telemetry/openinference.js";
import { DEFAULT_MODEL } from "./executors/shared.js";
import { providerByPrefix } from "lastlight-shared/providers";
import {
  providerEndpointOverrides,
  providerRegistry,
  PROVIDER_OVERRIDES_ENV,
} from "../config/provider-registry.js";
import {
  OAUTH_ONLY_PROVIDERS,
  oauthEnvVarForProvider,
  oauthProviderIdForModel,
} from "./oauth.js";
import { describeOAuthRefreshError, resolveOAuthApiKeyRedacted } from "./oauth-refresh.js";
import {
  runSandboxedAgent,
  runSandboxedCommand,
  withSandboxSession,
  type AfterProvision,
  type CommandSpec,
  type SandboxRunContext,
  type SandboxSession,
} from "./executors/orchestrator.js";
import { logger } from "../logging/logger.js";
import { CLAUDE_CODE_DEFAULTS, CLAUDE_CODE_NEEDS_DOCKER, isClaudeCodeModel } from "./claude-code/model-ref.js";
import { CLAUDE_CODE_TOKEN_ENV, sandboxEnvForClaudeCode } from "./claude-code/sandbox-env.js";
import { registerSecret, registerSecretsFromEnv } from "../security/secret-redaction.js";

const log = logger("executor");
// Re-exported for back-compat with existing importers (tests, dashboards,
// workflow phase executor).
export { RunResultAccumulator, stageSkillBundle, excludeFromGit, resetVerifyScript, VERIFY_SCRIPT_NAME, detectAccountError, mapStopReason, reclassifySuccess } from "./executors/shared.js";
export type { CommandSpec } from "./executors/orchestrator.js";

/**
 * The GitHub App credentials a run mints from, or undefined for the PAT path.
 *
 * `installationId` is deliberately absent: a mint is scoped to ONE installation
 * and the App may be installed on several accounts, so it is resolved from the
 * run's owner at mint time (via `InstallationDirectory`) rather than carried as
 * a single configured value.
 */
type GithubAppCreds = { appId: string; privateKeyPath: string };

/**
 * Resolve the App credentials to mint with from **boot config**, falling back to
 * `process.env` only when no config has been loaded (unit tests, embedders).
 *
 * Never gate the mint on live `process.env.GITHUB_APP_ID`. That was the second
 * half of issue #215: concurrent in-process runs used to splice `GITHUB_APP_* =
 * ""` into the shared env, and an interleaved restore could leave it falsy for
 * good — after which every run silently *skipped* the mint and forwarded whatever
 * stale `GITHUB_TOKEN` the last splice had left behind (wrong repo, wrong
 * profile, expired within the hour). `getRuntimeConfig()` is loaded once at boot,
 * so it can't be raced. Same reasoning as `resolveReviewGitHubClient` in
 * `workflows/handlers/post-review.ts`.
 *
 * `githubApiBaseUrl` set means GitHub is mocked (the evals harness points it at
 * an in-process fake and unsets the App env deliberately) — never mint against a
 * real installation for those runs; the static eval token is used instead.
 */
function resolveGithubApp(config: ExecutorConfig): GithubAppCreds | undefined {
  if (config.githubApiBaseUrl) return undefined;
  const fromConfig = getRuntimeConfig()?.githubApp;
  if (fromConfig) return { appId: fromConfig.appId, privateKeyPath: fromConfig.privateKeyPath };
  if (!process.env.GITHUB_APP_ID) return undefined;
  return {
    appId: process.env.GITHUB_APP_ID,
    privateKeyPath: process.env.GITHUB_APP_PRIVATE_KEY_PATH || "",
  };
}

/**
 * Shared run preparation for {@link executeAgent} and {@link executeCommand}:
 * resolve the taskId / state dir / backend, mint the scoped GitHub token,
 * assemble the sandbox env (git token, provider keys, OTEL), and compute the
 * pre-populate descriptor. Both the agent and the deterministic command paths
 * run in the same sandbox/workspace with the same git access, so they share
 * this setup verbatim.
 */
/** For a phase that fails before provisioning: there is no turn to authenticate. */
const noCredentials = async (): Promise<Record<string, string>> => ({});

async function prepareRun(
  config: ExecutorConfig,
  opts?: { taskId?: string; githubAccess?: GitSandboxAccess },
  /** A deterministic command phase never runs Claude Code, so never gets its token. */
  kind: "agent" | "command" = "agent",
): Promise<{
  taskId: string;
  stateDir: string;
  backend: SandboxBackend;
  ghEnv: Record<string, string>;
  /** One agent turn's model credential — see {@link resolveModelCredentials}. */
  credentialsFor: (model: string) => Promise<Record<string, string>>;
  mintedToken?: string;
  /**
   * The App installation token minted for this phase, revoked when the phase
   * ends ({@link revokePhaseToken}). Unset for a PAT, which is not ours to
   * revoke.
   */
  phaseToken?: string;
  /**
   * The phase's model-gateway grant (docker with a gateway provider): its token
   * is the phase's placeholder key, scoped to the providers its turns resolve.
   * Revoked when the phase ends.
   */
  gatewayGrant?: GatewayGrant;
  /**
   * The open web-search phase's search grant: its token is in the container
   * env, so it holds only the web-search scope, never a provider's. Revoked
   * when the phase ends.
   */
  webSearchGrant?: GatewayGrant;
  prePopulate?: PrePopulateSpec;
  /**
   * Set when a scoped GitHub token was expected (App configured + a github
   * access profile requested) but the mint FAILED. The caller must not run a
   * toolless agent in that case — without a token agentic-pi skips the entire
   * github extension (no `github_*` tools) and any pre-clone would fail too, so
   * the run can only flail. Callers fail the phase fast with this message.
   */
  mintError?: string;
  /** Which of the two failure modes {@link mintFailureResult} should describe. */
  mintErrorKind?: MintErrorKind;
  /** A configuration problem that makes this phase impossible to run; fail it before provisioning. */
  setupError?: string;
}> {
  const taskId = opts?.taskId || `task-${randomUUID().slice(0, 8)}`;
  const stateDir = config.stateDir || resolve("data");
  const backend: SandboxBackend = config.sandbox ?? "gondolin";

  // A `claude-code/` phase runs the Claude Code CLI in the docker sandbox,
  // signed in with the operator's own token. Both are hard requirements.
  const claudeCode = kind === "agent" && isClaudeCodeModel(config.model);
  if (claudeCode) {
    if (backend !== "docker") {
      return { taskId, stateDir, backend, ghEnv: {}, credentialsFor: noCredentials, setupError: CLAUDE_CODE_NEEDS_DOCKER };
    }
    const tokenEnv = (getRuntimeConfig()?.claudeCode ?? CLAUDE_CODE_DEFAULTS).tokenEnv;
    if (!process.env[tokenEnv]) {
      return {
        taskId,
        stateDir,
        backend,
        ghEnv: {},
        credentialsFor: noCredentials,
        setupError:
          `claude-code models need ${tokenEnv} set on the Last Light server ` +
          "(the token from `claude setup-token`)",
      };
    }
  }

  // Mint a scoped GitHub App token. Same flow as the legacy executor —
  // defense in depth so a downstream tool gating regression can't burn
  // more access than the profile allowed.
  //
  // The App's own credentials (GITHUB_APP_ID / _INSTALLATION_ID /
  // _PRIVATE_KEY_PATH) never reach a run: every run gets only the minted,
  // profile-scoped `GITHUB_TOKEN` below, so an agent can never mint itself a
  // token wider than its profile.
  //
  // `ghEnv` is the run's ONLY GitHub credential carrier: the container backends
  // pass it as the container env, and the in-process ones hand the same keys to
  // agentic-pi as `githubAuthEnv` (see `githubAuthEnvFrom` — an absent key means
  // "no credential", so nothing has to be blanked out here to suppress the
  // harness's own env any more; that blanking was issue #215).
  const ghEnv: Record<string, string> = {};
  let mintedToken: string | undefined;
  let phaseToken: string | undefined;
  let mintError: string | undefined;
  let mintErrorKind: MintErrorKind | undefined;
  // A run that names no repository gets no GitHub credential: a mint with no
  // repository list covers every repo the installation can reach, managed or
  // not, and there is nothing in one repo for the phase to act on.
  const requested = opts?.githubAccess;
  const access = requested && requested.owner && requested.repo ? requested : undefined;
  if (requested && !access) {
    log.info("No repository for this phase — no GitHub token minted", { taskId, profile: requested.profile });
  }
  const app = resolveGithubApp(config);

  // WHICH installation to mint against is a function of the run's OWNER. A
  // GitHub App installed on N accounts has N installation ids, and a token
  // minted against the wrong one 422s ("at least one repository ... is not
  // accessible to the parent installation") — which is precisely what every run
  // against a second org used to do. Resolved before the mint so an owner the
  // App simply isn't installed on fails with that sentence rather than GitHub's.
  const directory = app ? getInstallationDirectory() : undefined;
  let lookupError: string | undefined;
  const installationId = access
    ? await directory?.resolve(access.owner).catch((err: unknown) => {
        // The lookup failed and no fallback could be confirmed as this
        // owner's: fail the phase with that sentence, mint nothing.
        lookupError = err instanceof Error ? err.message : String(err);
        return undefined;
      })
    : undefined;

  if (app && access?.owner && lookupError) {
    mintErrorKind = "mint-failed";
    mintError = lookupError;
    log.warn("Could not determine the GitHub App installation", { taskId, owner: access.owner, repo: access.repo || "none" });
  } else if (app && access?.owner && !installationId) {
    mintErrorKind = "not-installed";
    mintError = `the GitHub App is not installed on "${access.owner}"`;
    log.warn("No GitHub App installation for owner", {
      taskId,
      owner: access.owner,
      repo: access.repo || "none",
      profile: access.profile,
    });
  } else if (app && access && installationId) {
    try {
      const permissions = GITHUB_PERMISSION_PROFILES[access.profile];
      // Always exactly the run's repository (a repo-less run mints nothing above).
      const repositories = [access.repo];
      // `task=` matters when runs overlap: several in-process runs interleave
      // their mints in one log, and without the task id you can't tell which
      // credential belongs to the run that later 403s (issue #215). `installation`
      // matters for the same reason across accounts.
      log.info("Minting git token", {
        taskId,
        profile: access.profile,
        owner: access.owner,
        installationId,
        repo: access.repo || "(unscoped)",
        permissions: permissions ? Object.keys(permissions).join(",") : "all",
      });
      const { token } = await refreshGitAuth({
        appId: app.appId,
        privateKeyPath: app.privateKeyPath,
        installationId,
        permissions,
        repositories,
      });
      mintedToken = token;
      phaseToken = token;
      registerSecret(token);
      ghEnv.GITHUB_TOKEN = token;
      ghEnv.GIT_TOKEN = token;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      // A repo-scoped mint that 422s against the RIGHT installation means the
      // installation can't access this repo (deleted / transferred / access
      // revoked). Record it so the caller fails the phase loudly instead of
      // running a toolless agent.
      mintError = msg;
      // GitHub also 422s a mint whose PERMISSIONS the App lacks ("The
      // permissions requested are not granted to this installation."). That
      // one fails on every repo, public ones included, and the fix is on the
      // App, not the repo list (#214).
      mintErrorKind = PERMISSIONS_NOT_GRANTED.test(msg) ? "permissions-missing" : "mint-failed";
      log.warn("Could not mint git token", {
        owner: access.owner,
        repo: access.repo || "none",
        installationId,
        profile: access.profile,
        err,
      });
    }
  } else if (access) {
    // PAT fallback: no GitHub App, but a static Personal Access Token is set.
    // Forward it directly — a PAT can't be per-run downscoped like an App
    // installation token, so it carries whatever scopes GitHub granted. A
    // read-only fine-grained PAT is the safe default; warn on repo-write
    // profiles so an operator running build/pr-fix under a PAT knows the
    // requested downscope isn't being applied.
    const pat = getRuntimeConfig()?.githubToken || process.env.GITHUB_TOKEN;
    if (pat) {
      if (GITHUB_PERMISSION_PROFILES[access.profile]?.contents === "write") {
        log.warn(
          "Using a static, operator-supplied GITHUB_TOKEN for a repo-write workflow — no App " +
            "configured, so this token was NOT minted for this run and the PAT's own scopes apply " +
            "(no per-run downscoping)",
          { taskId, profile: access.profile, repo: access.repo || "none" },
        );
      }
      mintedToken = pat;
      registerSecret(pat);
      ghEnv.GITHUB_TOKEN = pat;
      ghEnv.GIT_TOKEN = pat;
    }
  }

  // No pull request is bound to the merge tools (`MERGE_TARGETS_ENV` is never
  // set): a turn may merge or arm auto-merge only on a PR it opened itself.
  // Merging the run's own PR is the harness's decision, made in code after the
  // turn (dependabot-pr-merge's `DEPENDENCY_PR_ACTIONS_EFFECT`).

  // Provider credentials are NOT part of the sandbox env. The env is fixed when
  // the container starts and every process in it — the model's shell, repo
  // tests, install scripts, deterministic bash/script phases — inherits it, so
  // a key put there is readable by all of them, whatever model the phase runs.
  // Instead each agent TURN resolves the credential for its own model
  // (`credentialsFor` below) and the adapter attaches it to that one agent
  // process. A fan-out branch on another model resolves its own.
  //
  // Endpoint overrides (issue #373) are routing, not secrets, so they do stay
  // in the env: the container backends run `agentic-pi run` IN-GUEST and read
  // them from there as the fallback for its `--providers` flag. The in-process
  // backends get the same payload as an argument (`RunAgentOpts.providers`).
  //
  // Model gateway (docker only): a `sandboxGateway` provider's URL is swapped
  // for the gateway sidecar's here, and its key for a placeholder in
  // `credentialsFor`, so the real key never enters the sandbox. See
  // `sandbox/model-gateway.ts`.
  // The phase's egress mode picks the docker network the sandbox joins, so it
  // also picks which of the gateway's and collector's two addresses it can reach.
  const netMode = sandboxEgressMode(!!config.unrestrictedEgress);
  const endpointOverrides = applyModelGateway({}, providerEndpointOverrides(), backend, netMode).wire;
  if (endpointOverrides) ghEnv[PROVIDER_OVERRIDES_ENV] = JSON.stringify(endpointOverrides);
  // The phase's own gateway token: the gateway forwards a request only for a
  // scope this grant holds, so one phase's sandbox can't spend another
  // provider's key, or reach web search, by dialing the shared gateway.
  const gatewayGrant = backend === "docker" && gatewayEndpoints().length > 0 ? grantGatewayAccess(stateDir) : undefined;
  if (gatewayGrant) registerSecret(gatewayGrant.token);
  const credentialsFor = (model: string) => resolveModelCredentials(model, backend, stateDir, gatewayGrant);
  let webSearchGrant: GatewayGrant | undefined;

  // Web-search provider keys. Forwarded only when the step opted into
  // web search (`webSearch: true` on a durable agent step or session —
  // `explore` and `answer` today). agentic-pi auto-detects the provider from
  // whichever key is present (Tavily > Exa > Brave by default).
  //
  // With the model gateway on (docker + a `sandboxGateway` provider) the
  // sandbox gets only a placeholder per key and a base URL on the gateway, on
  // the phase's own network; the gateway adds the real key. Without it the
  // keys go into the sandbox env, where every process in it can read them.
  if (config.webSearch) {
    registerSecretsFromEnv(process.env, WEB_SEARCH_KEYS);
    // Only an open-egress phase gets search through the gateway (its search
    // routes exist on the open listener only); a strict phase gets none.
    //
    // The search token goes into the CONTAINER env, which every process in the
    // container can read, so it is a grant of its own holding only the
    // web-search scope. The phase grant above carries the turns' provider
    // scopes and reaches a turn only through its credential channel.
    let viaGateway = webSearchGatewayEnv(process.env, backend, netMode);
    if (viaGateway) {
      if (Object.keys(viaGateway).length > 0 && gatewayGrant) {
        webSearchGrant = grantGatewayAccess(stateDir);
        registerSecret(webSearchGrant.token);
        webSearchGrant.allow(WEB_SEARCH_SCOPE);
        viaGateway = webSearchGatewayEnv(process.env, backend, netMode, webSearchGrant.token)!;
      } else if (netMode === "strict") log.debug("Web search is not available to a strict-egress phase on docker", { taskId });
      Object.assign(ghEnv, viaGateway);
    } else {
      let handed = false;
      for (const k of WEB_SEARCH_KEYS) {
        const v = process.env[k];
        if (v) {
          ghEnv[k] = v;
          handed = true;
        }
      }
      if (handed && backend !== "none" && backend !== "gondolin" && !webSearchKeysInEnvWarned) {
        webSearchKeysInEnvWarned = true;
        log.warn("Web-search keys are in the sandbox env, readable by every process in it", {
          backend,
          fix: "on docker, route a model provider through the model gateway (sandboxGateway) and the search keys go through it too",
        });
      }
    }
  }

  // OTEL config for the agent runtime itself. On docker the agent runs
  // inside the container, so it reads this (the container env) and is
  // pointed at the in-network collector — never the real backend or its
  // auth headers. kubernetes and smol have no harness-written collector, so
  // they get labels only (or the operator's credential-free in-network
  // collector) — never the backend or its headers either. On gondolin/none the
  // agent runs in the harness process and inherits the harness SDK;
  // forwarding the host's OTEL_* here just re-affirms that config for any
  // child processes.
  if (config.otel?.enabled && config.otel.forwardToSandbox) {
    Object.assign(
      ghEnv,
      backend === "docker"
        ? getDockerSandboxOtelEnv(process.env, netMode)
        : backend === "none" || backend === "gondolin"
          ? getOtelEnvForSandbox()
          : getContainerSandboxOtelEnv(process.env),
    );
  }

  const prePopulate =
    access?.prePopulateBranch && mintedToken
      ? {
          owner: access.owner,
          repo: access.repo,
          branch: access.prePopulateBranch,
          baseBranch: access.baseBranch,
          headFetchRef: access.headFetchRef,
          token: mintedToken,
          runId: access.runId,
          shallow: access.shallow,
          recreateFromBase: access.recreateFromBase,
        }
      : undefined;

  // The Claude phase's container gets nothing GitHub- or provider-shaped: the
  // host keeps the minted token for the pre-clone above and for publishing what
  // the phase wrote. Its own Claude token is a per-turn credential like any
  // model key (`resolveModelCredentials`), so it never enters the container env.
  const sandboxEnv = claudeCode ? sandboxEnvForClaudeCode(ghEnv, providerRegistry().envKeys) : ghEnv;

  return {
    taskId,
    stateDir,
    backend,
    ghEnv: sandboxEnv,
    credentialsFor,
    mintedToken,
    phaseToken,
    gatewayGrant,
    webSearchGrant,
    prePopulate,
    mintError,
    mintErrorKind,
  };
}

const WEB_SEARCH_KEYS = ["TAVILY_API_KEY", "BRAVE_SEARCH_API_KEY", "EXA_API_KEY"] as const;
let webSearchKeysInEnvWarned = false;

/**
 * The env one agent turn needs to authenticate `model`, and nothing else.
 *
 * - **In-process backends (none / gondolin)** — `{}`. The model call runs in the
 *   harness process, which reads keys from its own env and OAuth logins from
 *   the credential store (`authFile`); nothing has to cross into a guest.
 * - **API-key provider** — that provider's `envKey` from the RESOLVED registry
 *   (so a custom provider resolves too).
 * - **Gateway provider** (`sandboxGateway` on docker) — only the placeholder:
 *   the gateway adds the real key, so no key or OAuth token enters the turn.
 * - **OAuth-backed model** — the refreshed token in the env var pi reads
 *   in-guest (ANTHROPIC_OAUTH_TOKEN / COPILOT_GITHUB_TOKEN). Codex has no
 *   in-guest route (chatgpt.com backend), so it can't authenticate there —
 *   warn rather than 401 mid-run, and point at a host-side backend.
 *
 * Every real value returned is registered for redaction first, so it is masked
 * in logs and transcripts from the moment it exists.
 */
export async function resolveModelCredentials(
  model: string,
  backend: SandboxBackend,
  stateDir: string,
  /** The phase's gateway grant: a gated provider's turn gets its token, and the grant this provider. */
  gatewayGrant?: GatewayGrant,
): Promise<Record<string, string>> {
  if (backend === "none" || backend === "gondolin") return {};
  // A claude-code phase authenticates the Claude Code CLI with the operator's
  // own token (`claude setup-token`), handed to the session process only.
  if (isClaudeCodeModel(model)) {
    const value = process.env[(getRuntimeConfig()?.claudeCode ?? CLAUDE_CODE_DEFAULTS).tokenEnv];
    if (!value) return {};
    registerSecret(value, { pinned: true });
    return { [CLAUDE_CODE_TOKEN_ENV]: value };
  }
  const out: Record<string, string> = {};
  const prefix = model.split("/")[0] ?? "";
  const spec = providerRegistry().byPrefix(prefix);
  if (spec) {
    const gated = applyModelGateway({}, undefined, backend).env[spec.envKey];
    // The gateway holds this provider's credential: the turn gets only the
    // phase's gateway token (granted this provider), never a subscription
    // token either.
    if (gated) {
      if (!gatewayGrant) return { [spec.envKey]: gated };
      gatewayGrant.allow(spec.prefix);
      return { [spec.envKey]: gatewayGrant.token };
    }
    const value = process.env[spec.envKey];
    if (value) {
      registerSecret(value, { pinned: true });
      out[spec.envKey] = value;
    }
  }

  const oauthId = oauthProviderIdForModel(model);
  if (!oauthId) return out;
  const oauthEnvVar = oauthEnvVarForProvider(oauthId);
  if (!oauthEnvVar) {
    log.warn(
      "Model uses OAuth provider with no in-guest env route — sandbox backend can't authenticate " +
        "it; use gondolin/none (host-side auth via the credential store) or an API-key provider",
      { model, oauthId, backend },
    );
    return out;
  }
  // An explicit token in the harness env wins over the stored login.
  const explicit = process.env[oauthEnvVar];
  if (explicit) {
    registerSecret(explicit, { pinned: true });
    out[oauthEnvVar] = explicit;
    return out;
  }
  try {
    // Registers the stored pair before the refresh and the new pair after.
    const res = await resolveOAuthApiKeyRedacted(oauthId, undefined, stateDir);
    if (res) {
      out[oauthEnvVar] = res.apiKey;
    } else {
      // No stored OAuth creds. Stay silent when the provider can fall back to
      // an API key (e.g. `anthropic` via ANTHROPIC_API_KEY, resolved above) —
      // warning about a missing OAuth login on every run was pure noise. Only
      // warn when there's genuinely no usable credential: an oauth-only
      // provider (Codex/Copilot) or no API key configured.
      const apiKeyEnv = providerByPrefix(oauthId)?.envKey;
      const hasApiKey = !!apiKeyEnv && (!!out[apiKeyEnv] || !!process.env[apiKeyEnv]);
      if (OAUTH_ONLY_PROVIDERS.has(oauthId) || !hasApiKey) {
        log.warn("Model needs an OAuth login but none is stored", {
          model,
          oauthId,
          hint: `lastlight oauth login ${oauthId}`,
        });
      }
    }
  } catch (err: unknown) {
    // Name and status only: the message can carry the provider's reply.
    log.warn("OAuth token refresh failed", { oauthId, ...describeOAuthRefreshError(err) });
  }
  return out;
}

/**
 * Why a run has no scoped GitHub token. Two genuinely different operator
 * actions, so they get two different sentences:
 *  - `not-installed` — the App has no usable installation on the repo's
 *    ACCOUNT: never installed, uninstalled, or suspended (a suspended
 *    installation still exists but 403s every mint). Install or un-suspend it
 *    there. (The 422 GitHub returns for the first case says "repository ... not
 *    accessible to the parent installation", which reads like a repo problem
 *    and sent the operator looking in the wrong place.)
 *  - `mint-failed`   — the right installation exists but rejected the mint:
 *    the repo was deleted, transferred, or its access revoked.
 */
type MintErrorKind = "not-installed" | "permissions-missing" | "mint-failed";

/** GitHub's 422 message when a token asks for a permission the App installation lacks. */
const PERMISSIONS_NOT_GRANTED = /permissions requested are not granted/i;

/**
 * Build the failed {@link ExecutionResult} returned when a scoped GitHub token
 * was expected but couldn't be minted (see `mintError`). Surfaced as a hard
 * phase failure (`error_fatal`) so the run stops cleanly with an actionable
 * message rather than handing the agent a session with no `github_*` tools.
 */
function mintFailureResult(
  access: GitSandboxAccess | undefined,
  mintError: string,
  kind: MintErrorKind = "mint-failed",
): ExecutionResult {
  const target = access ? `${access.owner}/${access.repo}` : "the target repo";
  const remedy =
    kind === "not-installed"
      ? `Install the GitHub App on the "${access?.owner ?? "target"}" account — ` +
        `or un-suspend it there if it is installed but suspended, or remove ` +
        `${access?.owner ?? "that owner"}/* from managedRepos.`
      : kind === "permissions-missing"
        ? `The GitHub App lacks a permission the "${access?.profile ?? "?"}" profile ` +
          `requests (see engine/github/profiles.ts) — this is not a repo-access ` +
          `problem. Grant the permission in the App's settings, have the ` +
          `installation owner accept the new permissions, then retry.`
      : `The GitHub App installation can't access this repo (deleted, ` +
        `transferred to another org, or access revoked) — remove it from ` +
        `managedRepos or grant the App access to the repo.`;
  return {
    success: false,
    output: "",
    turns: 0,
    durationMs: 0,
    stopReason: "error_fatal",
    error:
      `Could not mint a scoped GitHub token for ${target} ` +
      `(profile=${access?.profile ?? "?"}): ${mintError}. ${remedy}`,
  };
}

/** The result of a turn or command whose signal had already aborted: nothing ran. */
function abortedResult(signal: AbortSignal): ExecutionResult {
  const reason = signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? "aborted");
  return { success: false, output: "", turns: 0, durationMs: 0, stopReason: "aborted", error: `aborted before it started: ${reason}` };
}

export async function executeAgent(
  prompt: string,
  config: ExecutorConfig,
  opts?: {
    taskId?: string;
    /**
     * Fired as soon as the run gets a session id. Used to persist the id
     * onto the in-flight executions row so the dashboard can deep-link
     * the running phase to its live JSONL.
     */
    onSessionId?: (sessionId: string, transcriptPath?: string) => void;
    githubAccess?: GitSandboxAccess;
    /**
     * The agent phase's own `timeout_seconds`, resolved by the engine. Wins over
     * `sandbox.agentTimeoutSeconds` (issue #385).
     */
    timeoutSeconds?: number;
    /** Test seam — substitute a FakeSandbox. Defaults to the real factory. */
    sandboxFactory?: SandboxFactory;
    /** Stops the turn early (#435; `SandboxRunContext.signal`). */
    signal?: AbortSignal;
    /** Rebuild hook (#435): runs once the workspace is provisioned, before the turn. */
    afterProvision?: AfterProvision;
  },
): Promise<ExecutionResult> {
  // A cancelled turn mints no token and provisions nothing.
  if (opts?.signal?.aborted) return abortedResult(opts.signal);
  const prepared = await prepareRun(config, opts);
  try {
    return await executePreparedAgent(prompt, config, prepared, opts);
  } finally {
    await endPhase(prepared);
  }
}

/** The phase is over: revoke its GitHub token and its model-gateway grants. */
async function endPhase(prepared: {
  phaseToken?: string;
  gatewayGrant?: GatewayGrant;
  webSearchGrant?: GatewayGrant;
}): Promise<void> {
  for (const grant of [prepared.gatewayGrant, prepared.webSearchGrant]) {
    try {
      grant?.revoke();
    } catch (err) {
      log.warn("Could not revoke one of the phase's model-gateway grants", { err });
    }
  }
  await revokePhaseToken(prepared.phaseToken);
}

/**
 * Revoke the phase's installation token once the phase is over: the turn and
 * its host publish are done, or it failed or was cancelled. A copy the agent
 * took then stops working at once instead of at GitHub's expiry.
 */
async function revokePhaseToken(token: string | undefined): Promise<void> {
  if (!token) return;
  // Same API base as the mint (an App mint never runs against a mocked GitHub).
  const revoked = await revokeInstallationToken(token);
  log.debug("Phase token revoked", { revoked });
}

async function executePreparedAgent(
  prompt: string,
  config: ExecutorConfig,
  prepared: Awaited<ReturnType<typeof prepareRun>>,
  opts: Parameters<typeof executeAgent>[2],
): Promise<ExecutionResult> {
  const { taskId, stateDir, backend, ghEnv, credentialsFor, prePopulate, mintError, mintErrorKind, setupError, mintedToken } = prepared;
  const access = opts?.githubAccess;

  if (setupError) {
    return { success: false, output: "", turns: 0, durationMs: 0, stopReason: "error_fatal", error: setupError };
  }

  // Fail fast: an expected-but-failed token mint means no github_* tools (and a
  // doomed pre-clone). Don't burn a sandbox on a toolless run.
  if (mintError) return mintFailureResult(access, mintError, mintErrorKind);

  const runModel = config.model || DEFAULT_MODEL;
  const { system, modelName } = splitProviderModel(runModel);
  const spanAttrs = safeSpanAttributes({
    "agent.runtime": "agentic-pi",
    "sandbox.backend": backend,
    "task.id": taskId,
    repo: access?.repo,
    "github.profile": access?.profile,
    model: runModel,
    variant: config.variant,
    "web_search.enabled": config.webSearch === true,
    unrestricted_egress: config.unrestrictedEgress === true,
    "workflow.name": config.telemetry?.workflowName,
    "phase.name": config.telemetry?.phaseName,
    // OpenInference: render this as an AGENT span (model/tokens/cost) in Phoenix.
    // The keys survive safeSpanAttributes (they don't match the content scrubber);
    // per-turn tokens + cost are set later via the AgentSpanTree + setSpanAttributes.
    [OI.SPAN_KIND]: SpanKind.AGENT,
    ...(modelName ? { [OI.LLM_MODEL_NAME]: modelName } : {}),
    ...(system ? { [OI.LLM_SYSTEM]: system } : {}),
  });

  const ctx: SandboxRunContext = {
    config,
    taskId,
    stateDir,
    backend,
    env: ghEnv,
    credentialsFor,
    prePopulate,
    access,
    onSessionId: opts?.onSessionId,
    agentTimeoutSeconds: opts?.timeoutSeconds,
    sandboxFactory: opts?.sandboxFactory,
    hostGitToken: mintedToken,
    signal: opts?.signal,
    afterProvision: opts?.afterProvision,
  };
  return withSpan("lastlight.agent.execute", spanAttrs, (span) => runSandboxedAgent(prompt, ctx, span));
}

/**
 * Open ONE sandbox and run many turns in it — the multi-turn peer of
 * {@link executeAgent}, and the only entry point a `type: fanout` phase uses.
 *
 * Everything {@link executeAgent} does before the sandbox exists happens here
 * exactly ONCE for the whole fan-out: `prepareRun` (which mints the run's scoped
 * GitHub token — six branches must not mean six mints), the workspace
 * provision, the `AGENTS.md` write and the build-asset stage/harvest.
 *
 * The per-branch AGENT spans are opened by the CALLER around each
 * `session.runAgent`, not here, so a fan-out renders as one phase span with N
 * agent children rather than N flat siblings.
 *
 * Note `config` here is the PHASE-level config: it decides the backend, the
 * task, the egress policy and — via `config.model` — which OAuth provider (if
 * any) is resolved for the whole session. A branch may still override the model
 * per turn; on an OAuth-backed provider the phase-level model is what determined
 * the credential, which is why the fan-out keeps one model per phase in practice.
 */
export async function withAgentSession<T>(
  config: ExecutorConfig,
  opts: {
    taskId?: string;
    githubAccess?: GitSandboxAccess;
    sandboxFactory?: SandboxFactory;
    afterProvision?: AfterProvision;
  },
  fn: (session: SandboxSession) => Promise<T>,
): Promise<T> {
  const prepared = await prepareRun(config, opts);
  try {
    return await withPreparedSession(config, prepared, opts, fn);
  } finally {
    await endPhase(prepared);
  }
}

async function withPreparedSession<T>(
  config: ExecutorConfig,
  prepared: Awaited<ReturnType<typeof prepareRun>>,
  opts: Parameters<typeof withAgentSession>[1],
  fn: (session: SandboxSession) => Promise<T>,
): Promise<T> {
  const { taskId, stateDir, backend, ghEnv, credentialsFor, prePopulate, mintError, mintErrorKind, setupError, mintedToken } = prepared;
  const access = opts.githubAccess;
  if (setupError) throw new Error(setupError);

  // Fail fast, exactly as executeAgent does — except here the cost of not doing
  // so is N toolless sessions rather than one.
  if (mintError) {
    const failure = mintFailureResult(access, mintError, mintErrorKind);
    throw new Error(failure.error);
  }

  const ctx: SandboxRunContext = {
    config,
    taskId,
    stateDir,
    backend,
    env: ghEnv,
    credentialsFor,
    prePopulate,
    access,
    sandboxFactory: opts.sandboxFactory,
    hostGitToken: mintedToken,
    afterProvision: opts.afterProvision,
  };
  return withSandboxSession(ctx, fn);
}

// ── Deterministic command path (type: bash / type: script) ───────────
//
// Runs a deterministic shell command (or inline script) inside the SAME
// sandbox/workspace an agent phase would use — no LLM. The command's output is
// mirrored to a Claude-SDK-style session jsonl via the AgenticShim (the same
// shim agent phases use), so a bash/script phase shows up in the admin console
// and `lastlight session log` exactly like an agent turn: the command renders
// as a `bash` tool_use and its stdout/stderr as the tool_result.

export async function executeCommand(
  spec: CommandSpec,
  config: ExecutorConfig,
  opts?: {
    taskId?: string;
    githubAccess?: GitSandboxAccess;
    /** Per-step timeout in seconds. */
    timeoutSeconds?: number;
    /** Extra env forwarded into the command (e.g. upstream phase outputs). */
    sandboxEnv?: Record<string, string>;
    onSessionId?: (sessionId: string, transcriptPath?: string) => void;
    /**
     * Mirror the command output to a session jsonl (visible in the dashboard +
     * CLI). Default true. Set false for internal checks like `until_bash` that
     * shouldn't create a user-facing session log.
     */
    writeSession?: boolean;
    /** Test seam — substitute a FakeSandbox. Defaults to the real factory. */
    sandboxFactory?: SandboxFactory;
    /** Kills the command early (#435; `SandboxRunContext.signal`). */
    signal?: AbortSignal;
    /** Rebuild hook (#435): runs once the workspace is provisioned, before the turn. */
    afterProvision?: AfterProvision;
  },
): Promise<ExecutionResult> {
  if (opts?.signal?.aborted) return abortedResult(opts.signal);
  const prepared = await prepareRun(config, opts, "command");
  try {
    return await executePreparedCommand(spec, config, prepared, opts);
  } finally {
    await endPhase(prepared);
  }
}

async function executePreparedCommand(
  spec: CommandSpec,
  config: ExecutorConfig,
  prepared: Awaited<ReturnType<typeof prepareRun>>,
  opts: Parameters<typeof executeCommand>[2],
): Promise<ExecutionResult> {
  const { taskId, stateDir, backend, ghEnv, credentialsFor, prePopulate, mintError, mintErrorKind } = prepared;
  const access = opts?.githubAccess;

  if (mintError) return mintFailureResult(access, mintError, mintErrorKind);

  const spanAttrs = safeSpanAttributes({
    "agent.runtime": spec.kind,
    "sandbox.backend": backend,
    "task.id": taskId,
    repo: access?.repo,
    "github.profile": access?.profile,
    unrestricted_egress: config.unrestrictedEgress === true,
    "workflow.name": config.telemetry?.workflowName,
    "phase.name": config.telemetry?.phaseName,
  });

  const ctx: SandboxRunContext = {
    config,
    taskId,
    stateDir,
    backend,
    env: ghEnv,
    credentialsFor,
    prePopulate,
    access,
    onSessionId: opts?.onSessionId,
    sandboxFactory: opts?.sandboxFactory,
    signal: opts?.signal,
    afterProvision: opts?.afterProvision,
  };
  return withSpan("lastlight.command.execute", spanAttrs, () =>
    runSandboxedCommand(spec, ctx, {
      timeoutSeconds: opts?.timeoutSeconds,
      sandboxEnv: opts?.sandboxEnv,
      writeSession: opts?.writeSession,
    }),
  );
}
