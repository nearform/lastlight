import { describe, test, after } from "node:test";
import assert from "node:assert/strict";

import { createBashTool } from "@earendil-works/pi-coding-agent";

import {
  createGondolinBashOps,
  type GondolinExec,
  guestExecEnv,
} from "../../src/sandbox/gondolin.js";

/** A VM stand-in: records each exec's options and exits 0 with no output. */
function fakeVm(): { vm: GondolinExec; calls: Array<{ argv: unknown; env?: Record<string, string> }> } {
  const calls: Array<{ argv: unknown; env?: Record<string, string> }> = [];
  const vm = {
    exec(argv: unknown, opts?: { env?: Record<string, string> }) {
      calls.push({ argv, env: opts?.env });
      const result = { ok: true, exitCode: 0, stdout: "", stderr: "" };
      return Object.assign(Promise.resolve(result), {
        async *output() {},
      });
    },
  } as unknown as GondolinExec;
  return { vm, calls };
}

const HOST_SECRET = "HOST_ONLY_SECRET_FOR_GONDOLIN_TEST";
process.env[HOST_SECRET] = "sk-host-should-never-reach-guest";
after(() => {
  delete process.env[HOST_SECRET];
});

describe("gondolin bash ops — guest env", () => {
  test("pi's bash tool hands the guest the sandbox env, never the host process.env", async () => {
    const { vm, calls } = fakeVm();
    const cwd = process.cwd();
    const tool = createBashTool(cwd, {
      operations: createGondolinBashOps(vm, cwd, { GITHUB_TOKEN: "ghs_sandbox", FEATURE: "on" }),
    });
    await tool.execute("call-1", { command: "env" }, undefined, undefined);

    assert.equal(calls.length, 1);
    const env = calls[0].env ?? {};
    assert.equal(env.GITHUB_TOKEN, "ghs_sandbox");
    assert.equal(env.FEATURE, "on");
    assert.equal(env[HOST_SECRET], undefined, "a host secret reached the guest exec env");
    assert.ok(
      !Object.values(env).includes("sk-host-should-never-reach-guest"),
      "a host secret value reached the guest exec env",
    );
    assert.equal(env.PATH, undefined, "the host PATH must not reach the guest");
  });

  test("no configured sandbox env → the guest gets no host vars at all", async () => {
    const { vm, calls } = fakeVm();
    const cwd = process.cwd();
    const tool = createBashTool(cwd, { operations: createGondolinBashOps(vm, cwd) });
    await tool.execute("call-1", { command: "env" }, undefined, undefined);
    assert.deepEqual(calls[0].env, {});
  });

  test("guestExecEnv keeps pi's PI_* session vars and drops everything else", () => {
    const env = guestExecEnv(
      { GH_TOKEN: "t" },
      {
        PI_SESSION_ID: "s1",
        PI_MODEL: "gpt",
        PI_PROVIDER: "openai",
        PI_REASONING_LEVEL: "low",
        PI_SESSION_FILE: "/x.jsonl",
        PI_UNRELATED: "nope",
        ANTHROPIC_API_KEY: "sk-ant",
        ADMIN_SECRET: "adm",
      },
    );
    assert.deepEqual(env, {
      GH_TOKEN: "t",
      PI_SESSION_ID: "s1",
      PI_MODEL: "gpt",
      PI_PROVIDER: "openai",
      PI_REASONING_LEVEL: "low",
      PI_SESSION_FILE: "/x.jsonl",
    });
  });
});
