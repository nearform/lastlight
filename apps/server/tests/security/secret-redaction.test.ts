import { afterEach, describe, expect, it } from "vitest";
import pino from "pino";
import {
  REDACTED,
  containsSecret,
  redactSecrets,
  redactSecretsDeep,
  registerSecret,
  registerSecretsFromEnv,
  resetSecretsForTest,
  setClockForTest,
} from "#src/security/secret-redaction.js";
import { redactingStream, wrap } from "#src/logging/logger.js";

const KEY = "sk-redaction-test-abcdef123456";

afterEach(() => resetSecretsForTest());

describe("secret redaction", () => {
  it("masks every occurrence of a registered value", () => {
    registerSecret(KEY);
    expect(redactSecrets(`a ${KEY} b ${KEY}`)).toBe(`a ${REDACTED} b ${REDACTED}`);
  });

  it("ignores values too short to be a credential, so ordinary text survives", () => {
    registerSecret("true");
    registerSecret("8644");
    expect(redactSecrets("enabled=true port=8644")).toBe("enabled=true port=8644");
  });

  it("registers from env, skipping absent keys", () => {
    registerSecretsFromEnv({ A_KEY: KEY, EMPTY: "" }, ["A_KEY", "EMPTY", "MISSING"]);
    expect(containsSecret(`x${KEY}x`)).toBe(true);
  });

  it("masks inside structured values and returns the same object when clean", () => {
    registerSecret(KEY);
    const clean = { a: ["nothing here"] };
    expect(redactSecretsDeep(clean)).toBe(clean);
    expect(redactSecretsDeep({ a: [{ t: `k=${KEY}` }] })).toEqual({ a: [{ t: `k=${REDACTED}` }] });
  });

  it("never evicts a pinned credential, however many per-run values follow", () => {
    registerSecretsFromEnv({ PROVIDER_KEY: KEY }, ["PROVIDER_KEY"]);
    for (let i = 0; i < 6000; i++) registerSecret(`ghs_per-run-token-${i.toString().padStart(6, "0")}`);
    expect(redactSecrets(`k=${KEY}`)).toBe(`k=${REDACTED}`);
  });

  it("keeps a per-run value for its TTL however many others follow, then drops it", () => {
    let t = 1_000_000;
    setClockForTest(() => t);
    try {
      registerSecret("ghs_still-valid-token-0001");
      // Well past the old 512 count cap, inside the TTL: still masked.
      for (let i = 0; i < 1000; i++) registerSecret(`ghs_later-token-${i.toString().padStart(6, "0")}`);
      expect(containsSecret("ghs_still-valid-token-0001")).toBe(true);
      // A day later the next registration prunes it.
      t += 24 * 60 * 60 * 1000 + 1;
      registerSecret("ghs_next-day-token-000001");
      expect(containsSecret("ghs_still-valid-token-0001")).toBe(false);
      expect(containsSecret("ghs_next-day-token-000001")).toBe(true);
    } finally {
      setClockForTest();
    }
  });

  it("masks a longer value whole when a shorter registered value is inside it", () => {
    registerSecret("sk-shared-prefix-0123"); // pinned order would try this first
    registerSecret("sk-shared-prefix-0123-and-a-suffix");
    expect(redactSecrets("a sk-shared-prefix-0123-and-a-suffix b sk-shared-prefix-0123 c")).toBe(
      `a ${REDACTED} b ${REDACTED} c`,
    );
  });

  it("masks the JSON-escaped form of a value with escapable characters", () => {
    const odd = 'tok"with\\quote-0123456789';
    registerSecret(odd);
    expect(redactSecretsDeep({ v: odd })).toEqual({ v: REDACTED });
    expect(JSON.stringify({ v: odd })).not.toBe(redactSecrets(JSON.stringify({ v: odd })));
  });
});

describe("logger redaction", () => {
  it("masks a registered value in the message, fields and err stack", () => {
    registerSecret(KEY);
    const lines: string[] = [];
    const base = pino(
      { serializers: { err: pino.stdSerializers.err }, messageKey: "msg" },
      redactingStream({ write: (l: string) => lines.push(l) }),
    );
    wrap(base).error(`calling with ${KEY}`, { header: `Bearer ${KEY}`, err: new Error(`401 for ${KEY}`) });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(KEY);
    const rec = JSON.parse(lines[0]!);
    expect(rec.msg).toBe(`calling with ${REDACTED}`);
    expect(rec.header).toBe(`Bearer ${REDACTED}`);
    expect(rec.err.message).toBe(`401 for ${REDACTED}`);
  });
});
