import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRunAgentScript } from "#src/sandbox/k8s/run-agent-script.js";
import { PROMPT_FILE } from "#src/sandbox/k8s/pod.js";
import { CGROUP_USAGE_SCRIPT } from "#src/sandbox/resource-usage.js";

/** Minimal valid input — every flag off, no skills. Individual tests spread
 *  over this to flip one thing at a time. */
const base = {
  profile: false,
  skillDirs: [] as readonly string[],
  thinking: false,
  webSearch: false,
  webSearchProvider: false,
  artifactUpload: false,
  gateTimeoutSeconds: 900,
};

describe("buildRunAgentScript", () => {
  it("never writes AGENTS.md — the agent context travels in the stdin frame", () => {
    const script = buildRunAgentScript(base);
    expect(script).not.toContain("AGENTS.md");
    expect(script).not.toContain("/lastlight/AGENTS.md");
  });

  it("always runs agentic-pi with the model bound to $1, sandbox none, no-session", () => {
    const script = buildRunAgentScript(base);
    expect(script).toContain('agentic-pi run --model "$1" --sandbox none --no-session');
  });

  it("reports the pod's cgroup usage after the agent (and any upload), before exiting with its code", () => {
    const script = buildRunAgentScript({ ...base, artifactUpload: true });
    const usageAt = script.indexOf(CGROUP_USAGE_SCRIPT);
    expect(usageAt).toBeGreaterThan(script.indexOf("rc=$?"));
    expect(usageAt).toBeGreaterThan(script.indexOf("sandbox-artifacts"));
    expect(script.endsWith("exit $rc")).toBe(true);
  });

  describe("--gate-timeout (#385)", () => {
    it("always emits the run's gate budget, rounded up", () => {
      expect(buildRunAgentScript({ ...base, gateTimeoutSeconds: 900 })).toContain("--gate-timeout 900");
      expect(buildRunAgentScript({ ...base, gateTimeoutSeconds: 90.5 })).toContain("--gate-timeout 91");
    });

    it("refuses a missing or non-positive budget rather than defaulting to a literal", () => {
      expect(() => buildRunAgentScript({ ...base, gateTimeoutSeconds: undefined as unknown as number })).toThrow(
        /gateTimeoutSeconds/,
      );
      expect(() => buildRunAgentScript({ ...base, gateTimeoutSeconds: 0 })).toThrow(/gateTimeoutSeconds/);
    });
  });

  describe("--profile", () => {
    it('emits --profile "$3" when profile is true', () => {
      const script = buildRunAgentScript({ ...base, profile: true });
      expect(script).toContain('--profile "$3"');
    });

    it("omits --profile entirely when profile is false", () => {
      const script = buildRunAgentScript({ ...base, profile: false });
      expect(script).not.toContain("--profile");
    });
  });

  describe("--skill", () => {
    it("emits one --skill flag per dir, in order", () => {
      const script = buildRunAgentScript({
        ...base,
        skillDirs: ["/lastlight-skills/pr-review", "/lastlight-skills/triage"],
      });
      expect(script).toContain("--skill /lastlight-skills/pr-review");
      expect(script).toContain("--skill /lastlight-skills/triage");
      const first = script.indexOf("--skill /lastlight-skills/pr-review");
      const second = script.indexOf("--skill /lastlight-skills/triage");
      expect(first).toBeLessThan(second);
    });

    it("emits no --skill flag when skillDirs is empty", () => {
      const script = buildRunAgentScript({ ...base, skillDirs: [] });
      expect(script).not.toContain("--skill");
    });
  });

  describe("--thinking", () => {
    it('emits --thinking "$4" when thinking is true', () => {
      const script = buildRunAgentScript({ ...base, thinking: true });
      expect(script).toContain('--thinking "$4"');
    });

    it("omits --thinking entirely when thinking is false", () => {
      const script = buildRunAgentScript({ ...base, thinking: false });
      expect(script).not.toContain("--thinking");
    });
  });

  describe("web search (F0 — the behaviour restored on the k8s backend)", () => {
    it("emits --no-web-search when webSearch is false — the suppressor agentic-pi needs " +
      "since it auto-enables search whenever any *_API_KEY is in env", () => {
      const script = buildRunAgentScript({ ...base, webSearch: false, webSearchProvider: false });
      expect(script).toContain("--no-web-search");
      expect(script).not.toContain("--web-search-provider");
    });

    it("omits --no-web-search AND --web-search-provider when webSearch is true but no " +
      "provider was set (agentic-pi auto-detects from the forwarded *_API_KEY)", () => {
      const script = buildRunAgentScript({ ...base, webSearch: true, webSearchProvider: false });
      expect(script).not.toContain("--no-web-search");
      expect(script).not.toContain("--web-search-provider");
    });

    it('emits --web-search-provider "$5" (and omits --no-web-search) when webSearch is ' +
      "true and a provider was set", () => {
      const script = buildRunAgentScript({ ...base, webSearch: true, webSearchProvider: true });
      expect(script).not.toContain("--no-web-search");
      expect(script).toContain('--web-search-provider "$5"');
    });

    it("never emits --web-search-provider when webSearch is false, even if a provider " +
      "was (nonsensically) marked set", () => {
      const script = buildRunAgentScript({ ...base, webSearch: false, webSearchProvider: true });
      expect(script).toContain("--no-web-search");
      expect(script).not.toContain("--web-search-provider");
    });
  });

  describe("artifact-upload block", () => {
    it("appends the tar+curl upload block after the agent exits when artifactUpload is true", () => {
      const script = buildRunAgentScript({ ...base, artifactUpload: true });
      expect(script).toContain("rc=$?");
      expect(script).toContain("tar -czf - .lastlight");
      expect(script).toContain("curl -sf -X POST");
      expect(script).toContain("Authorization: Bearer $LASTLIGHT_ARTIFACT_TOKEN");
      expect(script).toContain('"$2/internal/sandbox-artifacts"');
      expect(script).toContain("|| true");
      expect(script.trim().endsWith("exit $rc")).toBe(true);
    });

    it("omits the upload block entirely when artifactUpload is false", () => {
      const script = buildRunAgentScript({ ...base, artifactUpload: false });
      expect(script).not.toContain("tar -czf");
      expect(script).not.toContain("curl -sf -X POST");
      expect(script).not.toContain(".lastlight");
    });

    it("never runs the agent as a bare exec — the real exit code must be capturable so " +
      "the upload can't mask a failed run", () => {
      const script = buildRunAgentScript({ ...base, artifactUpload: true });
      expect(script.trim().startsWith("exec ")).toBe(false);
    });
  });

  describe("injection safety — model/endpoint/profile/thinking/provider stay argv-only", () => {
    it("the script text only ever references untrusted values via $1..$5 positions, " +
      "never as literal, interpolated text (the builder's input type has no field for " +
      "the actual model/endpoint/profile/thinking/provider strings — only booleans " +
      "deciding whether each flag appears)", () => {
      const script = buildRunAgentScript({
        profile: true,
        skillDirs: ["/lastlight-skills/pr-review"],
        thinking: true,
        webSearch: true,
        webSearchProvider: true,
        artifactUpload: true,
        gateTimeoutSeconds: 900,
      });
      expect(script).toMatch(/--model\s+"\$1"/);
      expect(script).not.toMatch(/--model\s+(?!"\$1")\S/);
      expect(script).toMatch(/--profile\s+"\$3"/);
      expect(script).not.toMatch(/--profile\s+(?!"\$3")\S/);
      expect(script).toMatch(/--thinking\s+"\$4"/);
      expect(script).not.toMatch(/--thinking\s+(?!"\$4")\S/);
      expect(script).toMatch(/--web-search-provider\s+"\$5"/);
      expect(script).not.toMatch(/--web-search-provider\s+(?!"\$5")\S/);
      expect(script).toMatch(/\$2\/internal\/sandbox-artifacts/);
    });
  });
});

describe("buildRunAgentScript — the prompt file (it carries the stdin secrets frame)", () => {
  it("is unlinked before agentic-pi reads it, and agentic-pi still gets every byte on stdin", () => {
    const dir = mkdtempSync(join(tmpdir(), "k8s-prompt-"));
    try {
      const prompt = join(dir, "prompt");
      const frame = '{"env":{"MCP_TOKEN":"secret"}}\nREVIEW THIS PR\n';
      writeFileSync(prompt, frame);
      // A stand-in agentic-pi: record stdin, then whether the prompt file still exists.
      const bin = join(dir, "bin");
      execFileSync("mkdir", [bin]);
      writeFileSync(
        join(bin, "agentic-pi"),
        `#!/bin/sh\ncat > "${dir}/stdin"\nif [ -e "${prompt}" ]; then echo present; else echo gone; fi > "${dir}/seen"\n`,
      );
      chmodSync(join(bin, "agentic-pi"), 0o755);
      // Only the agent line: the rest (upload, cgroup read) is not about the prompt.
      const script = buildRunAgentScript(base);
      const agentLine = script.slice(0, script.indexOf("rc=$?") + "rc=$?".length).split(PROMPT_FILE).join(prompt);
      execFileSync("sh", ["-c", `${agentLine}\nexit $rc`, "sh", "m", "", "", "", ""], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(readFileSync(join(dir, "stdin"), "utf-8")).toBe(frame);
      expect(readFileSync(join(dir, "seen"), "utf-8").trim()).toBe("gone");
      expect(existsSync(prompt)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns agentic-pi's own exit code through the pipe", () => {
    const script = buildRunAgentScript(base);
    expect(script).toMatch(/\| agentic-pi run [^\n]*; rc=\$\?/);
  });
});
