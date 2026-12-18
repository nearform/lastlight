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
 * A turn without a pi config gets neither the flag nor the frame, so its stdin
 * stays exactly the prompt.
 */

/** The `agentic-pi run` flag that says stdin opens with a secrets frame. */
export const STDIN_SECRETS_FLAG = "--stdin-secrets";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The frame line for `secrets`, newline included. `JSON.stringify` escapes any
 * newline inside a value, so the frame is always exactly one line. Throws on a
 * name that isn't an env var name; never echoes a value.
 */
export function stdinSecretsFrame(secrets: Record<string, string>): string {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(secrets)) {
    if (!ENV_NAME_RE.test(k)) throw new Error(`Refusing pi secret "${k}" — not an env var name`);
    if (typeof v !== "string") throw new Error(`Refusing pi secret "${k}" — value is not a string`);
    env[k] = v;
  }
  return `${JSON.stringify({ env })}\n`;
}

/** What the agent's stdin carries: the frame then the prompt, or the prompt alone without pi secrets. */
export function agentStdin(prompt: string, piSecrets: Record<string, string> | undefined): string {
  return piSecrets === undefined ? prompt : stdinSecretsFrame(piSecrets) + prompt;
}
