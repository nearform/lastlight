import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { LoggerPort } from "lastlight-workflow-engine";
import { registerSecret } from "../security/secret-redaction.js";
import { epochBumpListeners, type SessionEpoch } from "./auth.js";

/**
 * The admin session-signing key (`ADMIN_SECRET`) and the boot checks on the
 * other shared secret, `WEBHOOK_SECRET`.
 *
 * The key signs every admin and `/api/*` bearer token, and there is no
 * server-side session store, so it must never be a value anyone else knows.
 * Unset, it is generated once and kept in `$STATE_DIR/admin-secret`; set, it
 * must not be a known template value or shorter than {@link MIN_ADMIN_SECRET_LENGTH}.
 */

/** File under `$STATE_DIR` holding the generated key (mode 0600). */
export const ADMIN_SECRET_FILE = "admin-secret";

/**
 * The shortest operator-supplied key accepted. A generated key is 64 hex chars;
 * 16 keeps existing deployments and fixtures that already use a random value
 * booting.
 */
export const MIN_ADMIN_SECRET_LENGTH = 16;

/** A boot refusal for a secret: boot logs it and exits 78 (EX_CONFIG). */
export class SecretConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretConfigError";
  }
}

/**
 * Placeholder values shipped in templates, docs and older code — public, so
 * they authenticate nothing. The one list every boot check reads
 * (`ADMIN_SECRET`, `ADMIN_PASSWORD`, `WEBHOOK_SECRET`). Compared lowercased.
 */
const PLACEHOLDER_SECRETS = new Set([
  "lastlight-dev-secret",
  "generate-a-strong-secret-here",
]);
/** Prefixes of placeholder values: `change-me…`, `CHANGE_ME`, `your-secret-here`, `your-webhook-secret`, … */
const PLACEHOLDER_PREFIXES = ["change-me", "change_me", "changeme", "your-", "your_"];

/** Whether `value` is one of the placeholders in {@link PLACEHOLDER_SECRETS} / {@link PLACEHOLDER_PREFIXES}. */
export function isPlaceholderSecret(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (PLACEHOLDER_SECRETS.has(v)) return true;
  if (PLACEHOLDER_PREFIXES.some((p) => v.startsWith(p))) return true;
  // `<openssl rand -hex 32>` and any other `<fill me in>` template literal.
  if (v.startsWith("<") && v.endsWith(">")) return true;
  // `...` and other elisions.
  if (/^\.+$/.test(v)) return true;
  return false;
}

/** The shortest `ADMIN_PASSWORD` accepted at boot. */
export const MIN_ADMIN_PASSWORD_LENGTH = 16;

/**
 * Why `ADMIN_PASSWORD` is refused at boot, or null. Unset or empty means no
 * password login and is fine; a set value must not be a placeholder and must be
 * at least {@link MIN_ADMIN_PASSWORD_LENGTH} characters.
 */
export function adminPasswordProblem(value: string | undefined): string | null {
  if (!value) return null;
  if (isPlaceholderSecret(value)) {
    return "ADMIN_PASSWORD is a placeholder value — set it to a password of your own (e.g. `openssl rand -base64 24`), or unset it to use OAuth only.";
  }
  if (value.length < MIN_ADMIN_PASSWORD_LENGTH) {
    return `ADMIN_PASSWORD is shorter than ${MIN_ADMIN_PASSWORD_LENGTH} characters — set a longer one (e.g. \`openssl rand -base64 24\`), or unset it to use OAuth only.`;
  }
  return null;
}

/** Why an operator-supplied admin key is refused, or null when it is acceptable. */
export function weakAdminSecretReason(value: string): string | null {
  if (isPlaceholderSecret(value)) return "it is a published placeholder value";
  if (value.trim().length < MIN_ADMIN_SECRET_LENGTH) {
    return `it is shorter than ${MIN_ADMIN_SECRET_LENGTH} characters`;
  }
  return null;
}

export interface ResolveAdminSecretOptions {
  env: NodeJS.ProcessEnv;
  stateDir: string;
  log: LoggerPort;
}

/**
 * Resolve the admin session-signing key, once per boot.
 *
 * - `ADMIN_SECRET` unset or empty: read `$STATE_DIR/admin-secret`, or create it
 *   with 32 random bytes (hex), written atomically at mode 0600, so sessions
 *   survive restarts.
 * - `ADMIN_SECRET` set but weak: throw {@link SecretConfigError}.
 *
 * The value is registered for log redaction and never logged.
 */
export function resolveAdminSecret({ env, stateDir, log }: ResolveAdminSecretOptions): string {
  const fromEnv = env.ADMIN_SECRET?.trim() ?? "";
  if (fromEnv) {
    const reason = weakAdminSecretReason(fromEnv);
    if (reason) {
      throw new SecretConfigError(
        `ADMIN_SECRET is refused: ${reason}. Set it to a random value (e.g. \`openssl rand -hex 32\`), ` +
          `or unset it to have one generated into $STATE_DIR/${ADMIN_SECRET_FILE}.`,
      );
    }
    registerSecret(fromEnv, { pinned: true });
    log.info("Admin session key loaded", { source: "env" });
    return fromEnv;
  }

  const path = join(stateDir, ADMIN_SECRET_FILE);
  const persisted = readPersisted(path);
  if (persisted !== undefined) {
    const reason = weakAdminSecretReason(persisted);
    if (reason) {
      throw new SecretConfigError(
        `${path} is refused: ${reason}. Delete it to have a new key generated (this signs every session out).`,
      );
    }
    registerSecret(persisted, { pinned: true });
    log.info("Admin session key loaded", { source: "persisted", path });
    return persisted;
  }

  const generated = randomBytes(32).toString("hex");
  mkdirSync(stateDir, { recursive: true });
  writePrivateFileAtomic(path, generated + "\n");
  registerSecret(generated, { pinned: true });
  log.info("Admin session key loaded", { source: "generated", path });
  return generated;
}

/** Write `content` to `path` atomically (temp file + rename) at mode 0600. */
function writePrivateFileAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** File under `$STATE_DIR`, beside {@link ADMIN_SECRET_FILE}, holding the session epoch (mode 0600). */
export const SESSION_EPOCH_FILE = "session-epoch";

/**
 * The persisted "revoke all sessions" epoch (see `SessionEpoch` in `auth.ts`).
 * Read from `$STATE_DIR/session-epoch` once, or created with a random value;
 * {@link SessionEpoch.bump} writes a new random value atomically at mode 0600
 * and every token minted before it stops working. A random value rather than a
 * counter, so deleting the file also signs everyone out instead of reviving
 * tokens minted under a reset count.
 */
export function openSessionEpoch({ stateDir, log }: { stateDir: string; log: LoggerPort }): SessionEpoch {
  const path = join(stateDir, SESSION_EPOCH_FILE);
  let value = readPersisted(path);
  if (!value) {
    value = randomBytes(16).toString("hex");
    mkdirSync(stateDir, { recursive: true });
    writePrivateFileAtomic(path, value + "\n");
    log.info("Session epoch created", { path });
  }
  const bumps = epochBumpListeners();
  return {
    current: () => value!,
    bump: () => {
      const next = randomBytes(16).toString("hex");
      writePrivateFileAtomic(path, next + "\n");
      value = next;
      log.info("Session epoch bumped: every admin session is signed out", { path });
      bumps.notify();
      return next;
    },
    onBump: bumps.add,
  };
}

function readPersisted(path: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  // Tighten a key file someone created by hand with a looser mode.
  try {
    if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  } catch {
    /* best-effort */
  }
  return raw.trim();
}

/**
 * Why the webhook secret is refused at boot, or null. A GitHub App's deliveries
 * are verified with it, and it must match the value stored at GitHub, so it
 * cannot be generated — an empty or placeholder value refuses the boot.
 */
export function webhookSecretProblem(opts: { githubAppConfigured: boolean; webhookSecret?: string }): string | null {
  if (!opts.githubAppConfigured) return null;
  const secret = opts.webhookSecret?.trim() ?? "";
  if (!secret) {
    return "WEBHOOK_SECRET is required when the GitHub App is configured — set it to the App's webhook secret.";
  }
  if (isPlaceholderSecret(secret)) {
    return "WEBHOOK_SECRET is a placeholder value — set it to the App's webhook secret (e.g. `openssl rand -hex 32`, saved at GitHub too).";
  }
  return null;
}

/**
 * Why `JIRA_WEBHOOK_SECRET` is refused at boot (Jira enabled), or null. Jira
 * deliveries are verified with it and `lastlight jira webhook sync` sets it on
 * the webhook, so any random value works: empty, a placeholder (the env
 * template ships `...`), or shorter than {@link MIN_ADMIN_SECRET_LENGTH} refuses.
 */
export function jiraWebhookSecretProblem(webhookSecret: string | undefined): string | null {
  const secret = webhookSecret?.trim() ?? "";
  if (!secret) return "jira.enabled requires JIRA_WEBHOOK_SECRET";
  if (isPlaceholderSecret(secret)) {
    return "JIRA_WEBHOOK_SECRET is a placeholder value — set it to a random value (e.g. `openssl rand -hex 32`) and run `lastlight jira webhook sync`.";
  }
  if (secret.length < MIN_ADMIN_SECRET_LENGTH) {
    return `JIRA_WEBHOOK_SECRET is shorter than ${MIN_ADMIN_SECRET_LENGTH} characters — set a random value (e.g. \`openssl rand -hex 32\`) and run \`lastlight jira webhook sync\`.`;
  }
  return null;
}
