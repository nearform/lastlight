import { describe, expect, it } from "vitest";
import { credentialSpawnEnv } from "#src/sandbox/docker.js";

describe("docker credential env", () => {
  it("names the variable on argv and carries the value only in the CLI env", () => {
    const { flags, env } = credentialSpawnEnv({ OPENAI_API_KEY: "sk-argv-test-0123456789" });
    expect(flags).toEqual(["-e", "OPENAI_API_KEY"]);
    expect(flags.join(" ")).not.toContain("sk-argv-test");
    expect(env?.OPENAI_API_KEY).toBe("sk-argv-test-0123456789");
  });

  it("leaves the spawn env alone when there is no credential", () => {
    expect(credentialSpawnEnv(undefined)).toEqual({ flags: [], env: undefined });
  });

  it("refuses a bad key name or a control character without echoing the value", () => {
    expect(() => credentialSpawnEnv({ "bad-key": "x" })).toThrow(/not an env var name/);
    expect(credentialSpawnEnv({ my_key: "sk-lower-0123456789" }).flags).toEqual(["-e", "my_key"]);
    expect(() => credentialSpawnEnv({ K: "sk-secret\nmore" })).toThrow(/control character/);
    try {
      credentialSpawnEnv({ K: "sk-secret\nmore" });
    } catch (e) {
      expect(String(e)).not.toContain("sk-secret");
    }
  });
});
