import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildRunAgentScript } from "#src/sandbox/k8s/run-agent-script.js";

/**
 * Every agent turn runs with a fresh, empty pi agent dir.
 *
 * pi loads extensions, settings and a `SYSTEM.md` from its agent dir
 * (`~/.pi/agent`). In a reused container a previous phase's `bash` could have
 * written there; on the in-process backends it is the harness host's own dir,
 * shared by every run. `--fresh-agent-dir` (agentic-pi) gives each turn an
 * empty one. The checkout's own `.pi/` is refused separately: agentic-pi leaves
 * the project untrusted unless `trustProject` is set, and core never sets it —
 * asserted here too, since one stray flag would undo it.
 *
 * Asserted on source for the backends whose argv this suite can't run, as
 * `declared-skills-only.test.ts` does; the behaviour itself is proven in
 * agentic-pi's `test/project-trust.test.ts`.
 */
const SRC = (rel: string) => readFileSync(join(import.meta.dirname, "../../src/sandbox", rel), "utf8");

const k8sBase = {
  profile: false,
  skillDirs: [] as readonly string[],
  thinking: false,
  webSearch: false,
  webSearchProvider: false,
  artifactUpload: false,
  gateTimeoutSeconds: 900,
};

describe("every backend gives the agent a fresh pi agent dir", () => {
  it("in-process (gondolin + none) passes freshAgentDir to agentic-pi", () => {
    expect(SRC("sandbox.ts")).toMatch(/noSkills: true,[\s\S]{0,800}?freshAgentDir: true,/);
  });

  it("docker passes --fresh-agent-dir", () => {
    expect(SRC("docker.ts")).toContain('extraArgs.push("--fresh-agent-dir")');
  });

  it("smol passes --fresh-agent-dir", () => {
    expect(SRC("smol.ts")).toContain('piArgs.push("--fresh-agent-dir")');
  });

  it("kubernetes emits --fresh-agent-dir in the in-pod argv", () => {
    expect(buildRunAgentScript(k8sBase)).toContain("--fresh-agent-dir");
  });

  // Trust is the orchestrator's decision (`projectTrustFor`, from the
  // operator's `pi.trustProject`); an adapter only forwards it. So no backend
  // may turn it on by itself.
  it("no backend trusts the checkout's .pi/ on its own", () => {
    for (const file of ["sandbox.ts", "docker.ts", "smol.ts", "k8s/run-agent-script.ts", "k8s/kubernetes-sandbox.ts"]) {
      expect(SRC(file), file).not.toMatch(/trustProject: true\b|^\s*\w+\.push\("--trust-project"\)/m);
    }
    expect(SRC("docker.ts")).toContain('if (opts?.trustProject === true) extraArgs.push("--trust-project");');
    expect(SRC("smol.ts")).toContain('if (opts?.trustProject === true) piArgs.push("--trust-project");');
    expect(SRC("sandbox.ts")).toContain("trustProject: opts.trustProject === true,");
  });

  it("kubernetes emits --trust-project only when the orchestrator decided so", () => {
    expect(buildRunAgentScript(k8sBase)).not.toContain("--trust-project");
    expect(buildRunAgentScript({ ...k8sBase, trustProject: true })).toContain("--trust-project");
  });
});
