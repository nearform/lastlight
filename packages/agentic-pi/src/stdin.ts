export async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  return await new Promise((resolve, reject) => {
    process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

export class StdinSecretsError extends Error {
  override name = "StdinSecretsError";
}

/**
 * Split a `--stdin-secrets` stdin into its secrets frame and the prompt. The
 * frame is the first line — `{"env":{"NAME":"value",…}}` terminated by `\n` —
 * and the prompt is every byte after that newline, untouched.
 *
 * Secrets travel this way rather than as `docker exec -e` env because a
 * process's initial environment stays readable in `/proc/<pid>/environ` to
 * anything the model runs as the same UID, however hard we scrub
 * `process.env` afterwards. Error messages never quote the input: the frame's
 * values are the secrets (and V8's JSON.parse messages echo a slice of it).
 */
export function splitSecretsFrame(raw: string): { env: Record<string, string>; prompt: string } {
  const nl = raw.indexOf("\n");
  if (nl < 0) throw new StdinSecretsError("--stdin-secrets: no newline-terminated secrets frame on stdin");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(0, nl));
  } catch {
    throw new StdinSecretsError("--stdin-secrets: the first stdin line is not valid JSON");
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.env)) {
    throw new StdinSecretsError('--stdin-secrets: the first stdin line must be {"env":{"NAME":"value",…}}');
  }
  const env: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(parsed.env)) {
    if (typeof value !== "string") {
      throw new StdinSecretsError(`--stdin-secrets: env.${name} must be a string`);
    }
    env[name] = value;
  }
  return { env, prompt: raw.slice(nl + 1) };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
