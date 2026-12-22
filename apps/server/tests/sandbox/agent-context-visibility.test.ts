import { describe, it, expect } from "vitest";
import { mkdtempSync, existsSync } from "fs";
import { dirname, join, relative, isAbsolute } from "path";
import { tmpdir } from "os";

import { sandboxFor, type SandboxFactoryOpts } from "#src/sandbox/sandbox.js";

/**
 * The agent context must stay VISIBLE to the agent, on every backend — including
 * `gondolin`, which mounts ONLY `cwd` into the guest.
 *
 * The harness no longer writes `AGENTS.md`: it hands the persona to agentic-pi
 * as text with a notional path, `sandboxPathFor("AGENTS.md")` (the workspace
 * root), and agentic-pi slots it into pi's context-file walk where a file at
 * that path would have been found (`withAgentContext`). That walk runs UP from
 * `cwd` and the text is inlined into the system prompt, so the mount boundary
 * never applies to it — contrast `stageSkills`, whose SKILL.md the agent reads
 * with a tool (see `skill-staging.test.ts`). The pi half is pinned by
 * `packages/agentic-pi/test/context-file-walk.test.ts`.
 *
 * This file pins the half that lives here: the notional path is on the walk —
 * its directory an ANCESTOR of the agent's cwd, and above the checkout. Off the
 * walk, agentic-pi would append the persona after the repo's own files instead
 * of before them, a silent change in what the model reads.
 */
describe("the agent context's notional path stays on pi's context-file walk", () => {
  function opts(): SandboxFactoryOpts {
    return {
      taskId: "t1",
      egress: { unrestricted: false, hosts: [] },
      env: {},
      stateDir: mkdtempSync(join(tmpdir(), "ctx-vis-state-")),
      repoSubdir: "repo",
    };
  }

  /** Every directory pi's loader visits, walking up from `cwd` to the FS root. */
  function ancestorWalk(cwd: string): string[] {
    const dirs: string[] = [];
    for (let d = cwd; ; d = dirname(d)) {
      dirs.push(d);
      if (dirname(d) === d) return dirs;
    }
  }

  for (const backend of ["gondolin", "none"] as const) {
    it(`${backend}: the workspace root is an ancestor of the agent's cwd`, async () => {
      const sb = sandboxFor(backend, opts());
      const { hostWorkspaceDir, hostAgentCwd, agentCwd } = await sb.provision();

      // In-process backends run the agent in the harness process, so the two
      // views of the cwd coincide — the walk is over real host paths.
      expect(hostAgentCwd).toBe(agentCwd);
      expect(existsSync(hostWorkspaceDir)).toBe(true);

      // The persona's notional path is the workspace root's AGENTS.md…
      expect(sb.sandboxPathFor("AGENTS.md")).toBe(join(hostWorkspaceDir, "AGENTS.md"));
      // …in a directory pi will visit.
      expect(ancestorWalk(hostAgentCwd)).toContain(hostWorkspaceDir);

      // …and it is genuinely ABOVE the checkout, never inside it: that is what
      // places the persona ahead of the repo's own AGENTS.md, as it always was.
      const rel = relative(hostWorkspaceDir, hostAgentCwd);
      expect(rel).not.toBe("");
      expect(rel.startsWith("..")).toBe(false);
      expect(isAbsolute(rel)).toBe(false);
    });
  }

  it("gondolin: the persona's path sits OUTSIDE the guest mount, unlike the skill bundle", async () => {
    // Not a defect — the contrast IS the mechanism. The skill bundle has to be
    // under `cwd` because the agent `read`s SKILL.md through the sandboxed tool
    // (gondolin's `toGuestPath` throws "path escapes workspace" above `cwd`).
    // The persona does not, because it arrives as prompt text.
    const sb = sandboxFor("gondolin", opts());
    const { hostWorkspaceDir, agentCwd } = await sb.provision();

    expect(relative(agentCwd, join(hostWorkspaceDir, "AGENTS.md")).startsWith("..")).toBe(true);
  });
});
