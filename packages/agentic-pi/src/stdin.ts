import { isAbsolute } from "node:path";

import type { AgentContext } from "./agent-context.js";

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
 * Split a `--stdin-secrets` stdin into its frame and the prompt. The frame is
 * the first line — `{"env":{"NAME":"value",…},"agentContext":{"path":"…",
 * "content":"…"}}` terminated by `\n`, both keys optional — and the prompt is
 * every byte after that newline, untouched.
 *
 * Secrets travel this way rather than as `docker exec -e` env because a
 * process's initial environment stays readable in `/proc/<pid>/environ` to
 * anything the model runs as the same UID, however hard we scrub
 * `process.env` afterwards. The agent context (the host's persona + rules)
 * rides the same line so the host never has to write it into the
 * agent-writable workspace (see `agent-context.ts`). Error messages never
 * quote the input: the frame's values are the secrets (and V8's JSON.parse
 * messages echo a slice of it).
 */
export function splitSecretsFrame(raw: string): {
  env?: Record<string, string>;
  agentContext?: AgentContext;
  prompt: string;
} {
  const nl = raw.indexOf("\n");
  if (nl < 0) throw new StdinSecretsError("--stdin-secrets: no newline-terminated secrets frame on stdin");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(0, nl));
  } catch {
    throw new StdinSecretsError("--stdin-secrets: the first stdin line is not valid JSON");
  }
  if (!isPlainObject(parsed) || (parsed.env !== undefined && !isPlainObject(parsed.env))) {
    throw new StdinSecretsError('--stdin-secrets: the first stdin line must be {"env":{"NAME":"value",…}}');
  }
  let env: Record<string, string> | undefined;
  if (isPlainObject(parsed.env)) {
    env = Object.create(null) as Record<string, string>;
    for (const [name, value] of Object.entries(parsed.env)) {
      if (typeof value !== "string") {
        throw new StdinSecretsError(`--stdin-secrets: env.${name} must be a string`);
      }
      env[name] = value;
    }
  }
  let agentContext: AgentContext | undefined;
  if (parsed.agentContext !== undefined) {
    const ctx = parsed.agentContext;
    if (
      !isPlainObject(ctx) ||
      typeof ctx.content !== "string" ||
      (ctx.path !== undefined && (typeof ctx.path !== "string" || !isAbsolute(ctx.path)))
    ) {
      throw new StdinSecretsError(
        '--stdin-secrets: agentContext must be {"content":"…","path":"/absolute/path"} (path optional)',
      );
    }
    agentContext = { content: ctx.content, ...(ctx.path !== undefined ? { path: ctx.path } : {}) };
  }
  return { ...(env ? { env } : {}), ...(agentContext ? { agentContext } : {}), prompt: raw.slice(nl + 1) };
}

/**
 * Apply a `--stdin-secrets` stdin to `config`: the frame's `env` becomes
 * `piEnv`, its `agentContext` the run's agent context. Returns the prompt.
 */
export function applySecretsFrame(
  config: { piEnv?: Record<string, string>; agentContext?: AgentContext },
  raw: string,
): string {
  const frame = splitSecretsFrame(raw);
  if (frame.env) config.piEnv = frame.env;
  if (frame.agentContext) config.agentContext = frame.agentContext;
  return frame.prompt;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
