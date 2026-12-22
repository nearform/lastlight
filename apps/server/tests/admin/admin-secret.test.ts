import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { noopLogger } from "lastlight-workflow-engine";
import {
  adminPasswordProblem,
  ADMIN_SECRET_FILE,
  resolveAdminSecret,
  SecretConfigError,
  webhookSecretProblem,
} from "#src/admin/admin-secret.js";
import { redactSecrets, resetSecretsForTest } from "#src/security/secret-redaction.js";

let stateDir: string;
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "admin-secret-"));
  resetSecretsForTest();
});
afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
  resetSecretsForTest();
});

const resolve = (env: NodeJS.ProcessEnv) => resolveAdminSecret({ env, stateDir, log: noopLogger });
const keyFile = () => join(stateDir, ADMIN_SECRET_FILE);

describe("resolveAdminSecret", () => {
  it("unset: generates a 32-byte key, persists it at mode 0600, and reuses it on the next boot", () => {
    const first = resolve({});
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(keyFile(), "utf8").trim()).toBe(first);
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
    // No temp file left beside it.
    expect(readdirSync(stateDir)).toEqual([ADMIN_SECRET_FILE]);

    expect(resolve({})).toBe(first);
  });

  it.each([[""], ["   "]])("empty (%j) is treated as unset", (value) => {
    const key = resolve({ ADMIN_SECRET: value });
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ["the old default", "lastlight-dev-secret"],
    ["a change-me template value", "change-me-to-a-random-string"],
    ["the CHANGE_ME placeholder", "CHANGE_ME"],
    ["the openssl template literal", "<openssl rand -hex 32>"],
    ["15 characters", "a".repeat(15)],
    ["15 characters once trimmed", `  ${"b".repeat(15)}  `],
  ])("refuses %s", (_label, value) => {
    expect(() => resolve({ ADMIN_SECRET: value })).toThrow(SecretConfigError);
    // A refused key is never persisted in place of a generated one.
    expect(() => statSync(keyFile())).toThrow();
  });

  it("accepts a 16-character key and uses it verbatim", () => {
    const value = "0123456789abcdef";
    expect(resolve({ ADMIN_SECRET: value })).toBe(value);
    expect(() => statSync(keyFile())).toThrow();
  });

  it("an env key wins over a persisted file", () => {
    writeFileSync(keyFile(), "f".repeat(64));
    expect(resolve({ ADMIN_SECRET: "e".repeat(32) })).toBe("e".repeat(32));
  });

  it("refuses a persisted file that holds a weak key", () => {
    writeFileSync(keyFile(), "short\n");
    expect(() => resolve({})).toThrow(SecretConfigError);
  });

  it("tightens a hand-made key file to 0600", () => {
    writeFileSync(keyFile(), "d".repeat(64));
    chmodSync(keyFile(), 0o644);
    resolve({});
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
  });

  it("registers the resolved key for log redaction", () => {
    const generated = resolve({});
    expect(redactSecrets(`token signed with ${generated}`)).not.toContain(generated);
    const fromEnv = "9".repeat(40);
    resolve({ ADMIN_SECRET: fromEnv });
    expect(redactSecrets(`key=${fromEnv}`)).not.toContain(fromEnv);
  });
});

describe("webhookSecretProblem", () => {
  it.each([
    [false, "", null],
    [true, "", "refused"],
    [true, "   ", "refused"],
    [true, "CHANGE_ME", "refused"],
    [true, "change-me", "refused"],
    [true, "your-secret-here", "refused"],
    [true, "your-webhook-secret", "refused"],
    [true, "your-secret", "refused"],
    [true, "generate-a-strong-secret-here", "refused"],
    [true, "...", "refused"],
    [true, "e2e-webhook-secret", null],
  ] as const)("app=%s secret=%j", (githubAppConfigured, webhookSecret, expected) => {
    const problem = webhookSecretProblem({ githubAppConfigured, webhookSecret });
    if (expected === null) expect(problem).toBeNull();
    else expect(problem).toEqual(expect.any(String));
  });
});

describe("adminPasswordProblem", () => {
  it.each([[undefined], [""]])("unset (%j) is fine: no password login", (value) => {
    expect(adminPasswordProblem(value)).toBeNull();
  });

  it.each([["CHANGE_ME"], ["changeme"], ["ChangeMe-please-now-ok"], ["your-password-goes-here"], ["..."], ["a".repeat(15)]])(
    "refuses %j",
    (value) => {
      expect(adminPasswordProblem(value)).toEqual(expect.any(String));
    },
  );

  it("accepts a 16-character password", () => {
    expect(adminPasswordProblem("0123456789abcdef")).toBeNull();
  });
});
