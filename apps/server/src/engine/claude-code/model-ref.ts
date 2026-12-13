/**
 * The `claude-code` runtime is selected by a model reference, nothing else:
 * an operator who sets `models.<role>: claude-code/<model>` runs that role's
 * phases in the real, interactive Claude Code CLI inside the docker sandbox.
 * No default and no workflow names this prefix, so a deployment that never
 * writes one sees no change.
 */

export const CLAUDE_CODE_PREFIX = "claude-code/";

export const CLAUDE_CODE_NEEDS_DOCKER = "claude-code models need sandbox: docker";
/** A fan-out runs its branches in one shared sandbox; Claude Code sessions there would collide. */
export const CLAUDE_CODE_NOT_SHARED =
  "claude-code is not supported inside a fan-out phase: its branches share one sandbox, and Claude Code sessions there would collide. Use another model for the fan-out's branches";
export const CLAUDE_CODE_NOT_INSTALLED =
  "claude-code models need a sandbox image built with the Claude Code CLI " +
  "(LASTLIGHT_INSTALL_CLAUDE_CODE=true, then `lastlight server update --local`); the published images never include it";

export interface ClaudeCodeConfig {
  /** Env var on the harness that holds the operator's `claude setup-token` token. */
  tokenEnv: string;
  /** How long the session may take to reach its input prompt. */
  readyTimeoutSeconds: number;
  /** A session whose transcript does not grow for this long is stalled. */
  stallMinutes: number;
  /** How often the harness checks for the done marker. */
  pollSeconds: number;
}

export const CLAUDE_CODE_DEFAULTS: Readonly<ClaudeCodeConfig> = Object.freeze({
  tokenEnv: "CLAUDE_CODE_OAUTH_TOKEN",
  readyTimeoutSeconds: 60,
  stallMinutes: 15,
  pollSeconds: 2,
});

export function isClaudeCodeModel(model: string | undefined): boolean {
  return typeof model === "string" && model.startsWith(CLAUDE_CODE_PREFIX);
}

export function claudeCodeModelId(model: string): string {
  const id = model.startsWith(CLAUDE_CODE_PREFIX) ? model.slice(CLAUDE_CODE_PREFIX.length).trim() : "";
  if (!id) throw new Error(`"${model}" names no Claude model id after "${CLAUDE_CODE_PREFIX}"`);
  return id;
}

/**
 * Logged once at boot when any role runs on `claude-code/`. The runtime spends
 * the operator's own subscription on whatever the repos' issues and PRs say,
 * with permissions bypassed and nobody watching, so it is for one operator's
 * own machine and repos only. See docs/claude-code-runtime.md.
 */
export const CLAUDE_CODE_LOCAL_ONLY_WARNING =
  "A role runs on claude-code/: this runtime is for a single operator on their own machine and their own repos. " +
  "Do not use it on a shared or multi-user deployment, or on repos where people you do not trust can open issues " +
  "or PRs: their text drives a session that holds your subscription token. See docs/claude-code-runtime.md";

let localOnlyWarned = false;

/**
 * Log {@link CLAUDE_CODE_LOCAL_ONLY_WARNING} once per process. Boot calls it
 * when `models:` names claude-code/. The executor calls it on the first
 * claude-code turn too, since a phase's `model:` is a template only resolved
 * at run time, and boot cannot see it.
 */
export function warnClaudeCodeLocalOnly(warn: (msg: string) => void): void {
  if (localOnlyWarned) return;
  localOnlyWarned = true;
  warn(CLAUDE_CODE_LOCAL_ONLY_WARNING);
}

/**
 * How many times one run may wait out a usage limit before it fails instead.
 * A real limit resets within the subscription's window, so a run that keeps
 * hitting one is more likely fed a fake limit line than unlucky. A restart
 * starts a fresh count.
 */
export const MAX_USAGE_LIMIT_REQUEUES = 3;

/** True when any model role resolves to the `claude-code/` runtime. */
export function claudeCodeConfigured(models: Record<string, string | undefined>): boolean {
  return Object.values(models).some(isClaudeCodeModel);
}

/**
 * Normalize the operator's `claudeCode:` block. Malformed values stop the boot
 * rather than fall back: a stall watchdog of 0 would fail every phase, and a
 * silently ignored typo would hide that.
 */
export function parseClaudeCodeConfig(raw: unknown): ClaudeCodeConfig {
  const block =
    raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: ClaudeCodeConfig = { ...CLAUDE_CODE_DEFAULTS };
  const tokenEnv = block.tokenEnv;
  if (tokenEnv !== undefined && tokenEnv !== null) {
    if (typeof tokenEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv.trim())) {
      throw new Error("claudeCode.tokenEnv must be an environment variable name");
    }
    out.tokenEnv = tokenEnv.trim();
  }
  for (const key of ["readyTimeoutSeconds", "stallMinutes", "pollSeconds"] as const) {
    const v = block[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      throw new Error(`claudeCode.${key} must be a number greater than 0`);
    }
    out[key] = v;
  }
  return out;
}

/**
 * Prompt context for a phase on `model`. A Claude Code session has no GitHub
 * tools, so the prompt must not ask it to publish its notes: in `repo` mode
 * Last Light publishes them after the phase; in `server` mode the existing
 * harvest does. Other models get nothing extra.
 */
export function claudeCodePromptContext(
  model: string | undefined,
  buildAssets: "repo" | "server",
): { skipAgentPublish?: boolean; hostPublishesArtifacts?: boolean } {
  if (!isClaudeCodeModel(model)) return {};
  return { skipAgentPublish: true, hostPublishesArtifacts: buildAssets === "repo" };
}
