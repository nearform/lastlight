/**
 * Boot refuses (exit 78, EX_CONFIG) on a weak admin session key and on a
 * GitHub App with no webhook secret. Both checks run before the state DB opens
 * or anything listens, so a refused boot leaves nothing behind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startServer } from "#src/server.js";
import { resetRuntimeConfigForTests } from "#src/config/config.js";

/** A host where the docker sandbox backend (the packaged default) is ready. */
const dockerReady = { dockerReachable: () => true, imageExists: () => true, inContainer: () => false };

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

const KEYS = [
  "STATE_DIR",
  "LASTLIGHT_SKIP_DOTENV",
  "LASTLIGHT_OVERLAY_DIR",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  "WEBHOOK_SECRET",
  "ADMIN_SECRET",
  "ADMIN_PASSWORD",
  "LASTLIGHT_AUTH_DISABLED",
  "DATABASE_URL",
  "DB_PATH",
] as const;

let root: string;
let saved: Record<string, string | undefined>;
let pemPath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "boot-secrets-"));
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  pemPath = join(root, "app.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(pemPath, privateKey.export({ type: "pkcs1", format: "pem" }));
  Object.assign(process.env, {
    STATE_DIR: join(root, "state"),
    LASTLIGHT_SKIP_DOTENV: "1",
    ADMIN_PASSWORD: "boot-test-password",
  });
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitCalled(code);
  }) as never);
  resetRuntimeConfigForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetRuntimeConfigForTests();
  rmSync(root, { recursive: true, force: true });
});

async function bootExitCode(sandboxProbes = dockerReady): Promise<number | undefined> {
  try {
    await startServer({ port: 0, hostname: "127.0.0.1", testing: { skipOrphanedSandboxCleanup: true, sandboxProbes } });
  } catch (err) {
    if (err instanceof ExitCalled) return err.code;
    throw err;
  }
  throw new Error("boot was expected to refuse, but it started");
}

describe("boot refuses insecure secrets", () => {
  // The control: the same environment with acceptable secrets boots, so each
  // refusal below is the secret check and not some other boot failure.
  it("boots with a strong ADMIN_SECRET and an App with a webhook secret", async () => {
    Object.assign(process.env, {
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY_PATH: pemPath,
      WEBHOOK_SECRET: "a-real-webhook-secret",
      ADMIN_SECRET: "a-perfectly-random-admin-key",
    });
    // GitHub at a closed loopback port: boot's installation discovery fails
    // fast and offline instead of reaching the real API.
    const server = await startServer({
      port: 0,
      hostname: "127.0.0.1",
      testing: { skipOrphanedSandboxCleanup: true, sandboxProbes: dockerReady, githubApiBaseUrl: "http://127.0.0.1:9" },
    });
    await server.close();
  });

  it.each([["lastlight-dev-secret"], ["change-me-to-a-random-string"], ["CHANGE_ME"], ["fifteen-chars!!"]])(
    "a weak ADMIN_SECRET (%j) exits 78",
    async (value) => {
      process.env.ADMIN_SECRET = value;
      expect(await bootExitCode()).toBe(78);
      // Refused before the DB opened.
      expect(existsSync(join(root, "state", "lastlight.db"))).toBe(false);
    },
  );

  it.each([["CHANGE_ME"], ["changeme"], ["short-password"]])("ADMIN_PASSWORD=%j exits 78", async (value) => {
    process.env.ADMIN_PASSWORD = value;
    expect(await bootExitCode()).toBe(78);
    expect(existsSync(join(root, "state", "lastlight.db"))).toBe(false);
  });

  it.each([[""], ["CHANGE_ME"], ["your-secret-here"], ["your-webhook-secret"]])("a GitHub App with WEBHOOK_SECRET=%j exits 78", async (value) => {
    Object.assign(process.env, {
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY_PATH: pemPath,
      WEBHOOK_SECRET: value,
      ADMIN_SECRET: "a-perfectly-random-admin-key",
    });
    expect(await bootExitCode()).toBe(78);
    expect(existsSync(join(root, "state", "lastlight.db"))).toBe(false);
  });
});

describe("boot refuses a docker backend it cannot use", () => {
  // Secrets are acceptable here, so the refusal is the sandbox check's.
  beforeEach(() => {
    process.env.ADMIN_SECRET = "a-perfectly-random-admin-key";
  });

  it("exits 78 when the Docker daemon cannot be reached", async () => {
    expect(await bootExitCode({ ...dockerReady, dockerReachable: () => false })).toBe(78);
    expect(existsSync(join(root, "state", "lastlight.db"))).toBe(false);
  });

  it("exits 78 when the sandbox image is missing", async () => {
    expect(await bootExitCode({ ...dockerReady, imageExists: () => false })).toBe(78);
    expect(existsSync(join(root, "state", "lastlight.db"))).toBe(false);
  });
});
