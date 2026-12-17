import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { enumerateOverlayAssets } from "lastlight-shared/overlay-assets";

function makeTree(): { core: string; overlay: string } {
  const root = mkdtempSync(join(tmpdir(), "overlay-assets-"));
  const core = join(root, "core");
  const overlay = join(root, "instance");
  // Built-in assets.
  mkdirSync(join(core, "workflows", "prompts"), { recursive: true });
  mkdirSync(join(core, "crons"), { recursive: true });
  mkdirSync(join(core, "skills", "building"), { recursive: true });
  mkdirSync(join(core, "agent-context"), { recursive: true });
  writeFileSync(join(core, "crons", "cron-health.yaml"), "name: cron-health\nworkflow: repo-health\n");
  writeFileSync(join(core, "workflows", "prompts", "architect.md"), "# architect");
  writeFileSync(join(core, "skills", "building", "SKILL.md"), "# building");
  writeFileSync(join(core, "agent-context", "soul.md"), "# soul");
  return { core, overlay };
}

describe("enumerateOverlayAssets", () => {
  let core: string;
  let overlay: string;

  beforeEach(() => {
    ({ core, overlay } = makeTree());
  });

  it("returns [] when no overlay is given or it doesn't exist", () => {
    expect(enumerateOverlayAssets({ coreRoot: core })).toEqual([]);
    expect(enumerateOverlayAssets({ coreRoot: core, overlayRoot: join(overlay, "nope") })).toEqual([]);
  });

  it("tags overlay assets as shadowing a built-in vs added", () => {
    mkdirSync(join(overlay, "workflows", "prompts"), { recursive: true });
    mkdirSync(join(overlay, "skills", "building"), { recursive: true });
    mkdirSync(join(overlay, "skills", "custom"), { recursive: true });
    mkdirSync(join(overlay, "agent-context"), { recursive: true });
    // Workflow YAML is never listed: workflows are TS in core, and the file fails the boot.
    writeFileSync(join(overlay, "workflows", "build.yaml"), "kind: build\nname: build\n");
    // Shadows a built-in cron (under crons/, keyed by name, not filename).
    mkdirSync(join(overlay, "crons"), { recursive: true });
    writeFileSync(join(overlay, "crons", "health.yaml"), "name: cron-health\nworkflow: repo-health\n");
    // A cron left in workflows/ is not listed as a workflow (it fails the boot).
    writeFileSync(join(overlay, "workflows", "cron-old.yaml"), "kind: cron\nname: cron-old\nworkflow: repo-health\n");
    // Prompt: one shadowing, none added.
    writeFileSync(join(overlay, "workflows", "prompts", "architect.md"), "# overridden");
    // Skills: building shadows, custom is added.
    writeFileSync(join(overlay, "skills", "building", "SKILL.md"), "# overridden");
    writeFileSync(join(overlay, "skills", "custom", "SKILL.md"), "# custom");
    // Agent-context: soul shadows, extra is added.
    writeFileSync(join(overlay, "agent-context", "soul.md"), "# overridden");
    writeFileSync(join(overlay, "agent-context", "extra.md"), "# extra");

    const assets = enumerateOverlayAssets({ coreRoot: core, overlayRoot: overlay });
    const byKey = new Map(assets.map((a) => [`${a.type}:${a.name}`, a.shadowsDefault]));

    expect([...byKey.keys()].some((k) => k.startsWith("workflow:"))).toBe(false);
    expect(byKey.get("cron:cron-health")).toBe(true);
    expect(byKey.has("cron:cron-old")).toBe(false);
    expect(byKey.has("workflow:cron-old")).toBe(false);
    expect(byKey.get("prompt:architect.md")).toBe(true);
    expect(byKey.get("skill:building")).toBe(true);
    expect(byKey.get("skill:custom")).toBe(false);
    expect(byKey.get("agent-context:soul.md")).toBe(true);
    expect(byKey.get("agent-context:extra.md")).toBe(false);
  });

  it("treats everything as 'added' when there are no built-ins to compare", () => {
    mkdirSync(join(overlay, "skills", "custom"), { recursive: true });
    writeFileSync(join(overlay, "skills", "custom", "SKILL.md"), "# custom");
    const assets = enumerateOverlayAssets({ overlayRoot: overlay });
    expect(assets).toEqual([{ type: "skill", name: "custom", shadowsDefault: false }]);
  });
});
