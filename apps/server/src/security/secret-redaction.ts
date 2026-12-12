/**
 * Value-based secret redaction for everything the harness writes down: the
 * operational log, agent transcripts, OTel content, and the errors and command
 * output persisted on run rows.
 *
 * Key-based redaction (`SENSITIVE_KEY_RE`) can't catch a credential that turns
 * up in free text — an agent running `env` in its shell, a provider SDK echoing
 * a header into an error, a command's stderr tail. So this matches the VALUES:
 * the harness registers each credential it hands to a sandbox, and every
 * writer passes its text through {@link redactSecrets} first.
 *
 * Deliberately import-free: the logger depends on it, and the logger is
 * imported by nearly everything.
 */

/** What a registered value is replaced with. Names no key and no length. */
export const REDACTED = "[REDACTED]";

/**
 * Below this a value is too likely to occur by accident ("true", a port, a
 * short id) and redacting it would corrupt ordinary output. Every credential
 * the harness registers is far longer.
 */
const MIN_SECRET_LENGTH = 12;

/**
 * Cap on remembered PER-RUN values (minted GitHub tokens, refreshed OAuth
 * tokens): each is a new string, so they accumulate, and the oldest are evicted
 * first. Those expire within hours, so a value that falls off the end is long
 * dead. Long-lived credentials are registered `pinned` and never evicted —
 * otherwise enough runs would push a provider key out and it would stop being
 * masked.
 */
const MAX_EPHEMERAL_SECRETS = 512;

/** Long-lived credentials (provider keys, env OAuth tokens): never evicted. */
const pinned = new Set<string>();
// Insertion-ordered, so eviction is FIFO. Re-registering moves a value to the end.
const ephemeral = new Set<string>();

/**
 * Remember `value` so every later {@link redactSecrets} call masks it. Pass
 * `pinned: true` for a credential that lives as long as the process (a provider
 * key); leave it off for one minted or refreshed per run.
 */
export function registerSecret(value: string | undefined | null, opts: { pinned?: boolean } = {}): void {
  if (typeof value !== "string") return;
  const v = value.trim();
  if (v.length < MIN_SECRET_LENGTH) return;
  // A value with characters JSON escapes appears escaped in serialized output
  // (the log line, a transcript record), so remember that form too.
  const escaped = JSON.stringify(v).slice(1, -1);
  for (const form of escaped === v ? [v] : [v, escaped]) {
    if (opts.pinned) {
      ephemeral.delete(form);
      pinned.add(form);
    } else if (!pinned.has(form)) {
      ephemeral.delete(form);
      ephemeral.add(form);
    }
  }
  ordered = null;
  while (ephemeral.size > MAX_EPHEMERAL_SECRETS) {
    const oldest = ephemeral.values().next().value;
    if (oldest === undefined) break;
    ephemeral.delete(oldest);
  }
}

/**
 * Register the values of `keys` in `env` as long-lived (pinned) credentials;
 * absent or empty ones are skipped.
 */
export function registerSecretsFromEnv(
  env: Record<string, string | undefined>,
  keys: Iterable<string>,
): void {
  for (const k of keys) registerSecret(env[k], { pinned: true });
}

// Longest first, so a value that is a substring of a longer one can never be
// replaced first and leave the longer one's remainder in clear. Rebuilt lazily
// after a registration; reads vastly outnumber writes.
let ordered: string[] | null = null;

function allSecrets(): readonly string[] {
  if (!ordered) ordered = [...new Set([...pinned, ...ephemeral])].sort((a, b) => b.length - a.length);
  return ordered;
}

/** Whether `text` contains any registered value. */
export function containsSecret(text: string): boolean {
  if (pinned.size + ephemeral.size === 0 || text.length < MIN_SECRET_LENGTH) return false;
  for (const s of allSecrets()) if (text.includes(s)) return true;
  return false;
}

/** `text` with every registered value replaced by {@link REDACTED}. */
export function redactSecrets(text: string): string {
  if (!containsSecret(text)) return text;
  let out = text;
  for (const s of allSecrets()) if (out.includes(s)) out = out.split(s).join(REDACTED);
  return out;
}

/**
 * A JSON-shaped value with every registered secret masked in its strings.
 * Returns the input itself when nothing matches, which is nearly always, so the
 * per-event cost on the agent stream is one serialization.
 */
export function redactSecretsDeep<T>(value: T): T {
  if (pinned.size + ephemeral.size === 0) return value;
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return value;
  }
  if (json === undefined || !containsSecret(json)) return value;
  return JSON.parse(redactSecrets(json)) as T;
}

/** Test seam: forget every registered value. */
export function resetSecretsForTest(): void {
  pinned.clear();
  ephemeral.clear();
  ordered = null;
}
