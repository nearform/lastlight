/**
 * The pi secrets' stdin channel to a container's `agentic-pi run` (docker,
 * smol, kubernetes).
 *
 * A turn with a pi config resolves secrets — MCP `${VAR}` values and OAuth
 * bearer tokens. Sent as process env, they would sit in
 * `/proc/<pid>/environ` for the model's same-UID shell to read. Instead the
 * driver passes {@link STDIN_SECRETS_FLAG} and writes ONE line of JSON,
 * `{"env":{"NAME":"value",…}}\n`, as the first line of the agent's stdin,
 * followed by the prompt as before. agentic-pi reads that line, keeps the values
 * in memory for `${VAR}` resolution, and reads the rest of stdin as the prompt.
 *
 * The same line carries the run's agent context (the bot's persona + hard
 * rules) as `"agentContext":{"path":…,"content":…}`, so the harness never writes
 * it into the agent-writable workspace; agentic-pi injects it where pi's
 * context-file walk would have found a file at `path`.
 *
 * A turn with neither a pi config nor an agent context gets neither the flag
 * nor the frame, so its stdin stays exactly the prompt.
 */

/** The `agentic-pi run` flag that says stdin opens with a frame. */
export const STDIN_SECRETS_FLAG = "--stdin-secrets";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The run's agent context as the frame carries it: the text, and the sandbox path it notionally lives at. */
export interface StdinAgentContext {
  path: string;
  content: string;
}

/** What one frame carries: either part may be absent. */
export interface StdinFrame {
  /** The turn's pi secrets; set (possibly `{}`) exactly when the turn has a pi config. */
  secrets?: Record<string, string>;
  agentContext?: StdinAgentContext;
}

/** Whether `frame` needs a frame line (and so the flag) at all. */
export function hasStdinFrame(frame: StdinFrame): boolean {
  return frame.secrets !== undefined || frame.agentContext !== undefined;
}

/**
 * The frame line, newline included. `JSON.stringify` escapes any newline inside
 * a value, so the frame is always exactly one line. `env` is written only when
 * the turn has pi secrets — agentic-pi then resolves `${VAR}` from it alone.
 * Throws on a name that isn't an env var name; never echoes a value.
 */
export function stdinFrame(frame: StdinFrame): string {
  const out: { env?: Record<string, string>; agentContext?: StdinAgentContext } = {};
  if (frame.secrets !== undefined) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(frame.secrets)) {
      if (!ENV_NAME_RE.test(k)) throw new Error(`Refusing pi secret "${k}" — not an env var name`);
      if (typeof v !== "string") throw new Error(`Refusing pi secret "${k}" — value is not a string`);
      env[k] = v;
    }
    out.env = env;
  }
  if (frame.agentContext !== undefined) {
    out.agentContext = { path: frame.agentContext.path, content: frame.agentContext.content };
  }
  return `${JSON.stringify(out)}\n`;
}

/** What the agent's stdin carries: the frame then the prompt, or the prompt alone when there is nothing to frame. */
export function agentStdin(prompt: string, frame: StdinFrame): string {
  return hasStdinFrame(frame) ? stdinFrame(frame) + prompt : prompt;
}
