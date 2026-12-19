/**
 * Public library API.
 *
 * Two entry points:
 *
 * - `run(options)` — recommended. Runs agentic-pi in-process and returns
 *   a structured `RunResult`. Never touches `process.stdout` or `stderr`.
 *
 * - `runOnce(config, prompt, deps)` — lower-level. Use when you need the
 *   raw exit-code semantics of the CLI but want to supply your own sink
 *   (e.g. a writable stream).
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
 * if (!result.ok) throw new Error(result.fatalError?.message ?? "agent failed");
 * console.log(result.finalText);
 * console.log("cost", result.stats?.cost);
 * ```
 */

export { run } from "./run.js";
export type { RunOptions, RunResult, ThinkingLevel } from "./run.js";

export { runOnce } from "./runner.js";
export type { RunOnceDeps, RunOnceExitCode } from "./runner.js";

export { parseArgs } from "./args.js";
export type { RunConfig } from "./args.js";
export type { AgentContext } from "./agent-context.js";

export { parseProviderOverrides, PROVIDER_OVERRIDES_ENV } from "./providers.js";
export type { ProviderEndpointOverride, ProviderEndpointOverrides } from "./providers.js";
export { COMMAND_POLICY_ENV, classifyCommand, parseCommandPolicy } from "./command-policy.js";
export type { ClassifyOptions, CommandClass, CommandPolicy, CommandPolicyMode } from "./command-policy.js";
export type { CommandPolicyEvent } from "./command-policy-gate.js";
export { PI_CONFIG_ENV, parsePiRunConfig, validatePiRunConfig } from "./pi-config.js";
export type { CodemodeMode, McpExposure, PiRunConfig } from "./pi-config.js";
export type { McpServerState, McpServerStatus, McpStatusEvent } from "./extensions/mcp/index.js";

export {
  Emitter,
  StdoutSink,
  CollectorSink,
  TeeSink,
} from "./emitter.js";
export type { EmitterSink, EmitterRecord, EmitterContext } from "./emitter.js";

export { isGitAccessProfile } from "./extensions/github/index.js";
export type { GitAccessProfile } from "./extensions/github/index.js";
/** Credential shape for `RunOptions.githubAuthEnv` (the per-run GitHub creds). */
export type { GitHubAuthEnv } from "./extensions/github/auth.js";
export { MERGE_TARGETS_ENV, parseMergeTargets } from "./extensions/github/merge-targets.js";
