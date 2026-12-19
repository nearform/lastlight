import { PROMPT_FILE } from "./pod.js";
import { CGROUP_USAGE_SCRIPT } from "../resource-usage.js";
import { STDIN_SECRETS_FLAG } from "../stdin-secrets.js";

/**
 * Which optional `agentic-pi run` flags to emit, and whether the best-effort
 * artifact-upload block should run after the agent exits.
 *
 * Deliberately absent: the actual model, harness endpoint, profile,
 * thinking-level, and web-search-provider STRINGS. `runAgent`
 * (`kubernetes-sandbox.ts`) validates each of those against a closed set,
 * then execs the returned script as `sh -c SCRIPT sh $1 $2 $3 $4 $5` — model,
 * harness endpoint, profile, thinking, web-search provider — binding each to
 * its own positional arg at exec time. That's immune to quote-breaking
 * regardless of characters (the same contract `init-clone.ts` uses for
 * owner/repo/branch): since this builder's input has no field for the values
 * themselves, there's no way for one to be spliced into the script text by
 * mistake.
 */
export interface RunAgentScriptInput {
  /** Append `--profile "$3"` — the profile string itself is bound to `$3`. */
  readonly profile: boolean;
  /** Absolute in-pod skill directories (`SKILLS_MOUNT_DIR/<name>`, already
   *  sanitized by `stageSkills` before this is called) — each becomes its
   *  own `--skill <dir>`. Safe to splice directly into the script text: not
   *  user input, already charset-restricted. */
  readonly skillDirs: readonly string[];
  /** Append `--thinking "$4"` — the level string itself is bound to `$4`. */
  readonly thinking: boolean;
  /**
   * Whether this run has web search enabled at all. False (the default)
   * appends `--no-web-search` — REQUIRED, not cosmetic: agentic-pi
   * auto-enables its web-search extension whenever any `*_API_KEY` env var
   * is present in the container, so a phase that never opted in would
   * otherwise get search anyway. Mirrors the docker backend (`docker.ts`,
   * ~:358-373).
   */
  readonly webSearch: boolean;
  /** Append `--web-search-provider "$5"` — only takes effect when
   *  `webSearch` is also true; the provider string itself is bound to `$5`. */
  readonly webSearchProvider: boolean;
  /** Append `--trust-project` (the orchestrator's decision; see `RunAgentOpts.trustProject`). */
  readonly trustProject?: boolean;
  /**
   * Append `--stdin-secrets`: the prompt file opens with the frame
   * (`sandbox/stdin-secrets.ts`) — the pi secrets and/or the agent context.
   * Set exactly when the turn has either.
   */
  readonly stdinSecrets?: boolean;
  /** Append the best-effort `.lastlight/` tar+curl upload block (see below).
   *  The artifact bearer token travels via env (`LASTLIGHT_ARTIFACT_TOKEN`,
   *  in the pod's creds Secret), never as an argv value. */
  readonly artifactUpload: boolean;
  /**
   * The run's effective `gate.timeoutSeconds` — always emitted as
   * `--gate-timeout <n>` (issue #385). A NUMBER, validated and rounded up by
   * {@link buildRunAgentScript}, so it is safe to splice into the script text.
   */
  readonly gateTimeoutSeconds: number;
}

function agentRunFlags(input: RunAgentScriptInput): string {
  const webSearchFlag = input.webSearch
    ? input.webSearchProvider
      ? `--web-search-provider "$5"`
      : ""
    : "--no-web-search";
  return [
    `--gate-timeout ${Math.ceil(input.gateTimeoutSeconds)}`,
    input.profile ? `--profile "$3"` : "",
    input.thinking ? `--thinking "$4"` : "",
    webSearchFlag,
    ...input.skillDirs.map((dir) => `--skill ${dir}`),
    // The declared `skills:` list is the WHOLE list — same reasoning as
    // `--no-web-search` above, and for the same reason it is REQUIRED rather
    // than cosmetic: Pi's own discovery otherwise adds every skill present in
    // the image or the pod's home. Explicit `--skill` dirs still load.
    "--no-skills",
    // A fresh pi agent dir per turn: same reasoning as docker.ts.
    "--fresh-agent-dir",
    input.trustProject === true ? "--trust-project" : "",
    input.stdinSecrets === true ? STDIN_SECRETS_FLAG : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Builds the in-pod shell script for a `runAgent` run.
 *
 * Fixed shape, independent of the input flags:
 * 1. `agentic-pi run`, reading the prompt from stdin (piped from
 *    `PROMPT_FILE`, which is unlinked before agentic-pi reads it — never a CLI
 *    arg or inline env) with whichever
 *    flags {@link agentRunFlags} decided. Its real exit code is captured
 *    (`rc=$?`) rather than left to a bare `exec`, so step 2 can run
 *    afterwards without masking it. (The run's agent context reaches
 *    agentic-pi in the prompt file's first line, the stdin frame — never a
 *    workspace `AGENTS.md`.)
 * 2. When `artifactUpload` is set: a best-effort tar+upload of `.lastlight/`
 *    (`|| true` — a hiccup here must never turn a successful agent run into
 *    a reported failure) to the harness's `/internal/sandbox-artifacts`
 *    route, bearer-authed with `$LASTLIGHT_ARTIFACT_TOKEN` (env, not argv).
 * 3. The pod's cgroup CPU / memory reading as one marker line on stdout
 *    (`resource-usage.ts`) — the harness strips it off the log stream.
 * 4. `exit $rc` — restores the agent's own result regardless of steps 2–3.
 */
export function buildRunAgentScript(input: RunAgentScriptInput): string {
  if (
    typeof input.gateTimeoutSeconds !== "number" ||
    !Number.isFinite(input.gateTimeoutSeconds) ||
    input.gateTimeoutSeconds <= 0
  ) {
    throw new Error(
      `Refusing to build the agent script: gateTimeoutSeconds must be a positive number (got ${String(input.gateTimeoutSeconds)})`,
    );
  }
  const flags = agentRunFlags(input);
  // The prompt file opens with the stdin secrets frame. A subshell opens it as
  // its stdin, unlinks it, then `cat`s the open descriptor into the pipe. The
  // pipe reaches EOF only when that subshell has exited, and agentic-pi reads
  // stdin to EOF before it starts the model, so by the time the model's shell
  // can run anything the file is gone and no process holds it open.
  const runAgent =
    `{ rm -f ${PROMPT_FILE}; cat; } < ${PROMPT_FILE} | ` +
    `agentic-pi run --model "$1" --sandbox none --no-session ${flags} ; rc=$?`;
  const uploadBlock = input.artifactUpload
    ? "\n" +
      `if [ -d .lastlight ]; then\n` +
      `  tar -czf - .lastlight | curl -sf -X POST ` +
      `-H "Authorization: Bearer $LASTLIGHT_ARTIFACT_TOKEN" ` +
      `--data-binary @- "$2/internal/sandbox-artifacts" || true\n` +
      `fi`
    : "";

  return `${runAgent}${uploadBlock}\n${CGROUP_USAGE_SCRIPT}\nexit $rc`;
}
