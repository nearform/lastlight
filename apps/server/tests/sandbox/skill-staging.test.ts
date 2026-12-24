import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, lstatSync, readFileSync } from "fs";
import { join, basename } from "path";
import { tmpdir } from "os";
import { execFileSync } from "child_process";

import { sandboxFor, type SandboxFactoryOpts } from "#src/sandbox/sandbox.js";

/**
 * Skill staging must land REAL files inside the mounted cwd for gondolin — a
 * symlink's target is the skill source in the install tree, outside the guest's
 * only mount (cwd), so it would dangle and the agent couldn't read SKILL.md.
 * `none` copies too (#650): its symlink resolved, but a search that doesn't
 * follow links (`find`) saw an empty folder, and a triage concluded its skill
 * wasn't staged. Regression guard for both.
 */
describe("InProcessSandbox.stageSkills — a real copy on gondolin and none", () => {
  function makeSkill(): string {
    const root = mkdtempSync(join(tmpdir(), "skill-src-"));
    const dir = join(root, "code-review");
    mkdirSync(join(dir, "references"), { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "# code-review\nthe rubric\n");
    writeFileSync(join(dir, "references", "checklist.md"), "- check things\n");
    return dir;
  }

  function opts(): SandboxFactoryOpts {
    return {
      taskId: "t1",
      egress: { unrestricted: false, hosts: [] },
      env: {},
      stateDir: mkdtempSync(join(tmpdir(), "skill-state-")),
      repoSubdir: "repo",
    };
  }

  it("gondolin copies the skill tree (real files, dereferenced) into the mounted cwd", async () => {
    const skill = makeSkill();
    const sb = sandboxFor("gondolin", opts());
    const { agentCwd } = await sb.provision();
    const staged = sb.stageSkills("review", [skill]);

    expect(staged).toHaveLength(1);
    const dest = staged![0];
    // Inside the mounted cwd (the repo), so agentic-pi maps it into /workspace.
    expect(dest.startsWith(agentCwd)).toBe(true);
    // A real directory, NOT a symlink — survives a mount that shares only cwd.
    expect(lstatSync(dest).isSymbolicLink()).toBe(false);
    expect(lstatSync(dest).isDirectory()).toBe(true);
    // Content (incl. nested references/) is physically present.
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toContain("the rubric");
    expect(lstatSync(join(dest, "references", "checklist.md")).isFile()).toBe(true);
  });

  it("none copies the skill at the workspace root, so a search that doesn't follow links finds it (#650)", async () => {
    const skill = makeSkill();
    const sb = sandboxFor("none", opts());
    const { hostWorkspaceDir } = await sb.provision();
    const staged = sb.stageSkills("review", [skill]);

    expect(staged).toHaveLength(1);
    const dest = staged![0];
    expect(basename(dest)).toBe("code-review");
    expect(dest.startsWith(join(hostWorkspaceDir, ".lastlight-skills"))).toBe(true);
    expect(lstatSync(dest).isSymbolicLink()).toBe(false);
    expect(lstatSync(dest).isDirectory()).toBe(true);
    // What `find .lastlight-skills -name SKILL.md` (no -L) sees: the real file.
    const found = execFileSync("find", [join(hostWorkspaceDir, ".lastlight-skills"), "-name", "SKILL.md"], { encoding: "utf8" });
    expect(found.trim().split("\n")).toEqual([join(dest, "SKILL.md")]);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toContain("the rubric");
    expect(lstatSync(join(dest, "references", "checklist.md")).isFile()).toBe(true);
  });
});
